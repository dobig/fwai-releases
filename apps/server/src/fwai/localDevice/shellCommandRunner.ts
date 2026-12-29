// fwai: runs a cloud environment's command in the user's shell on this computer, through a
// platform's adapters (localExecPlatform.ts, localExecWindows.ts). Login-file output never reaches the command's
// output, a slow login falls back to the last login PATH, and ending the run ends the whole tree.
import * as NodeOS from "node:os";

import type { FwaiLocalExecOutputStream } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  type LocalCommandExecution,
  type LocalCommandExit,
  LocalCommandFailure,
  LocalCommandRunner,
  layerUnsupported,
} from "./LocalCommandRunner.ts";
import { hostLocalExecPlatform } from "./localExecHost.ts";
import type {
  FwaiLocalExecPlatform,
  FwaiLocalShellMode,
  FwaiLocalStreamDecoder,
} from "./localExecPlatform.ts";

/** How long login files may take before the command runs without them. */
const LOGIN_STARTUP_TIMEOUT = Duration.seconds(10);
/** After a slow login, later commands skip it for this long. */
const SLOW_LOGIN_MEMORY = Duration.minutes(10);
/** After the shell exits, how long output from what it left behind is still read. */
const OUTPUT_DRAIN_GRACE = Duration.millis(500);
/** Login-file output kept while waiting for the marker; anything older is dropped. */
const MAX_PRELUDE_CHARS = 64 * 1024;

export interface ShellCommandRunnerOptions {
  readonly platform: FwaiLocalExecPlatform;
  readonly home: string;
  /** The environment commands start from (the server's, which the desktop fills from login). */
  readonly env: NodeJS.ProcessEnv;
  readonly loginStartupTimeout?: Duration.Input;
  readonly slowLoginMemory?: Duration.Input;
}

/**
 * Drops what a stream carries before `marker`. With `capturePath`, the stream starts with the
 * marker, the shell's PATH and the marker again.
 */
export class PreludeFilter {
  private buffer = "";
  private done = false;
  private readonly marker: string;
  private readonly capturePath: boolean;
  path: string | null = null;

  constructor(marker: string, capturePath: boolean) {
    this.marker = marker;
    this.capturePath = capturePath;
  }

  get ready() {
    return this.done;
  }

  /** The command's output in `text`, "" while the prelude lasts. */
  push(text: string): string {
    if (this.done) return text;
    this.buffer += text;
    const first = this.buffer.indexOf(this.marker);
    if (first === -1) {
      // Keep only a tail the marker could still start in.
      if (this.buffer.length > this.marker.length) {
        this.buffer = this.buffer.slice(-(this.marker.length - 1));
      }
      return "";
    }
    const afterFirst = first + this.marker.length;
    if (!this.capturePath) return this.finish(afterFirst);
    const second = this.buffer.indexOf(this.marker, afterFirst);
    if (second === -1) {
      if (this.buffer.length - afterFirst > MAX_PRELUDE_CHARS) {
        // Not a PATH: give up on it and pass everything after the first marker.
        return this.finish(afterFirst);
      }
      this.buffer = this.buffer.slice(first);
      return "";
    }
    this.path = this.buffer.slice(afterFirst, second);
    return this.finish(second + this.marker.length);
  }

  private finish(from: number) {
    const rest = this.buffer.slice(from);
    this.buffer = "";
    this.done = true;
    return rest;
  }
}

const SIGNAL_IN_MESSAGE = /signal: '([A-Z0-9]+)'/u;

/** The spawner reports a signal exit as an error; turn it back into an exit. */
function signalExit(message: string): LocalCommandExit | null {
  const signal = SIGNAL_IN_MESSAGE.exec(message)?.[1];
  if (signal === undefined) return null;
  const number = (NodeOS.constants.signals as Record<string, number | undefined>)[signal];
  return { exitCode: 128 + (number ?? 0), signal };
}

type Attempt =
  | { readonly type: "exited"; readonly exit: LocalCommandExit }
  /** The login files did not finish in time, or the shell ended before the command began. */
  | { readonly type: "no-startup" };

const spawnFailed = (message: string) => new LocalCommandFailure({ code: "spawn_failed", message });

export const make = Effect.fn("ShellCommandRunner.make")(function* (
  options: ShellCommandRunnerOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const { platform, home } = options;
  const loginStartupTimeout = Duration.fromInputUnsafe(
    options.loginStartupTimeout ?? LOGIN_STARTUP_TIMEOUT,
  );
  const slowLoginMemory = Duration.toMillis(
    Duration.fromInputUnsafe(options.slowLoginMemory ?? SLOW_LOGIN_MEMORY),
  );
  let loginPath: string | null = null;
  let skipLoginUntil = 0;

  const attempt = (
    execution: LocalCommandExecution,
    cwd: string,
    mode: FwaiLocalShellMode,
    onSpawned: Effect.Effect<void>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const token = yield* Effect.all([Random.nextInt, Random.nextInt, Random.nextInt]);
        const marker = `__fwai_${token.map((part) => Math.abs(part).toString(36)).join("")}__`;
        const invocation = platform.shell.invocation({
          command: execution.request.command,
          marker,
          mode,
        });
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(invocation.executable, [...invocation.args], {
              cwd,
              env: {
                ...platform.shell.environment({ base: options.env, loginPath, mode }),
                ...invocation.env,
              },
              extendEnv: false,
              stdin: "ignore",
              ...platform.processTree.spawnOptions,
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              spawnFailed(`Could not start ${invocation.executable}: ${error.message}`),
            ),
          );
        // Ends the tree unless the command ran to its exit, which may leave work running.
        let ranToExit = false;
        const tree = platform.processTree.track?.(handle.pid);
        if (tree !== undefined) {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => (ranToExit ? tree.close() : tree.terminate())),
          );
        }
        yield* onSpawned;

        const ready = yield* Deferred.make<void>();
        const stdout = new PreludeFilter(marker, true);
        const pump = (
          stream: FwaiLocalExecOutputStream,
          bytes: Stream.Stream<Uint8Array, unknown>,
          filter: PreludeFilter,
          text?: FwaiLocalStreamDecoder,
        ) => {
          const decoder = new TextDecoder();
          const emit = Effect.fn("ShellCommandRunner.emit")(function* (text: string) {
            const out = filter.push(text);
            // Only stdout's marker starts the command; stderr's may be read first.
            if (filter === stdout && filter.ready) {
              if (filter.path !== null && /[\\/]/u.test(filter.path)) loginPath = filter.path;
              yield* Deferred.succeed(ready, undefined);
            }
            if (out.length > 0) yield* execution.output(stream, out);
          });
          return bytes.pipe(
            Stream.runForEach((chunk) => {
              const decoded = decoder.decode(chunk, { stream: true });
              return emit(text === undefined ? decoded : text.push(decoded));
            }),
            Effect.andThen(
              Effect.suspend(() => {
                const decoded = decoder.decode();
                return emit(text === undefined ? decoded : text.push(decoded) + text.end());
              }),
            ),
            Effect.ignore,
          );
        };
        const pumps = yield* Effect.all(
          [
            pump("stdout", handle.stdout, stdout),
            pump(
              "stderr",
              handle.stderr,
              new PreludeFilter(marker, false),
              invocation.stderrDecoder,
            ),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.forkScoped);

        const exited = yield* handle.exitCode.pipe(
          Effect.map((exitCode): LocalCommandExit => ({ exitCode, signal: null })),
          Effect.catch((error) => {
            const cause = error.cause instanceof Error ? error.cause.message : "";
            const exit = signalExit(cause);
            return exit === null
              ? Effect.fail(spawnFailed(`The command's shell failed: ${error.message}`))
              : Effect.succeed(exit);
          }),
          Effect.forkScoped,
        );

        if (mode === "login") {
          const first = yield* Deferred.await(ready).pipe(
            Effect.as("ready" as const),
            Effect.raceFirst(Fiber.await(exited).pipe(Effect.as("exited" as const))),
            Effect.timeoutOption(loginStartupTimeout),
          );
          // A quick command can exit before its marker is read: read what it printed first, so
          // a command that ran is never run again.
          if (Option.isSome(first) && first.value === "exited") {
            yield* Fiber.join(pumps).pipe(Effect.timeoutOption(OUTPUT_DRAIN_GRACE));
          }
          // Closing the scope ends the shell's process group before the fallback runs.
          if (!stdout.ready) return { type: "no-startup" } satisfies Attempt;
        }

        const exit = yield* Fiber.join(exited);
        ranToExit = true;
        // Something left in the background may hold the pipes open; the scope ends it.
        yield* Fiber.join(pumps).pipe(Effect.timeoutOption(OUTPUT_DRAIN_GRACE));
        return { type: "exited", exit } satisfies Attempt;
      }),
    );

  const run = Effect.fn("LocalCommandRunner.run")(function* (execution: LocalCommandExecution) {
    const { request } = execution;
    const base = platform.paths.baseDirectory({
      base: request.base,
      syncedFolders: execution.syncedFolders,
      home,
    });
    if (base === null) {
      return yield* spawnFailed(
        "This computer no longer syncs the project's folder; give an absolute or `~` path.",
      );
    }
    const cwd = platform.paths.resolveCwd({ cwd: request.cwd, base, home });
    const info = yield* fs.stat(cwd).pipe(Effect.option);
    if (Option.isNone(info)) {
      return yield* spawnFailed(`The directory ${cwd} does not exist on this computer.`);
    }
    if (info.value.type !== "Directory") {
      return yield* spawnFailed(`${cwd} is not a directory.`);
    }

    let reported = false;
    const onSpawned = Effect.suspend(() => {
      if (reported) return Effect.void;
      reported = true;
      return execution.started(cwd);
    });

    const now = yield* Clock.currentTimeMillis;
    if (now >= skipLoginUntil) {
      const login = yield* attempt(execution, cwd, "login", onSpawned);
      if (login.type === "exited") return login.exit;
      skipLoginUntil = (yield* Clock.currentTimeMillis) + slowLoginMemory;
      yield* Effect.logWarning(
        "the login shell did not start in time; running commands with the last login PATH",
        { shell: platform.shell.shell },
      );
    }
    const fallback = yield* attempt(execution, cwd, "fallback", onSpawned);
    if (fallback.type === "exited") return fallback.exit;
    return yield* spawnFailed("The shell did not start the command.");
  });

  return LocalCommandRunner.of({ run });
});

/** This computer's runner: the shell runner where a platform has adapters, else refusal. */
export const layerHost = Layer.unwrap(
  Effect.gen(function* () {
    const host = yield* hostLocalExecPlatform;
    if (host.type === "unsupported") return layerUnsupported(host.message);
    const env = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    return Layer.effect(LocalCommandRunner, make({ platform: host.platform, home, env }));
  }),
);
