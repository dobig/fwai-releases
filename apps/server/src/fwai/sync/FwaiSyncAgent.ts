// fwai: the environment end of cloud sync. One WebSocket runs one bundled `mutagen-agent`
// and relays its stdio; the protocol is in README.md next to this file.
import * as NodeOS from "node:os";

import {
  FWAI_SYNC_AGENT_CLOSE_CODES,
  FWAI_SYNC_AGENT_IDLE_TIMEOUT_MS,
  FWAI_SYNC_AGENT_MAX_PER_SESSION,
  FWAI_SYNC_AGENT_PING_INTERVAL_MS,
  FwaiSyncAgentClientMessage,
  FwaiSyncAgentQuery,
  FwaiSyncAgentErrorCode,
  type FwaiSyncAgentServerMessage,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Cause from "effect/Cause";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Socket from "effect/socket/Socket";

import { FWAI_SYNC_WORKSPACE_ROOT_ENV } from "./FwaiSyncSnapshots.ts";
import { type GitActivity, watchGitActivity } from "./gitActivity.ts";

const FWAI_MUTAGEN_AGENT_ENV = "T3CODE_FWAI_MUTAGEN_AGENT";
const FWAI_MUTAGEN_AGENT_DEFAULT_PATH = "/opt/mutagen/mutagen-agent";

// The agent gets only what it needs to find its home and temp space, never the server's secrets.
const AGENT_ENV_NAMES = ["HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "TMPDIR", "TZ"];

const decodeQuery = Schema.decodeUnknownEffect(FwaiSyncAgentQuery);
const decodeClientMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(FwaiSyncAgentClientMessage),
);

/** Mutagen's own version handshake compares major.minor.patch and nothing else. */
const release = (version: string) => /^(\d+\.\d+\.\d+)/.exec(version.trim())?.[1];

class SyncAgentRefusal extends Schema.TaggedError<SyncAgentRefusal>()("SyncAgentRefusal", {
  code: FwaiSyncAgentErrorCode,
  detail: Schema.String,
}) {}

const refuse = (code: FwaiSyncAgentErrorCode, detail: string) =>
  new SyncAgentRefusal({ code, detail });

const gitBusy = refuse("git_busy", "sync waits while git runs in the cloud environment.");

export interface FwaiSyncAgentOptions {
  readonly agentPath: string;
  readonly pingIntervalMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxPerSession?: number;
  /** Git commands in synced repositories; sync is turned away while one runs. */
  readonly gitActivity?: Pick<GitActivity, "isBusy" | "onBusy">;
}

export class FwaiSyncAgent extends Context.Service<
  FwaiSyncAgent,
  {
    /**
     * Serves one upgraded socket for `sessionId` until the agent exits or the client goes away;
     * the agent never outlives the call. `query` is the request's raw search parameters.
     */
    readonly serve: (
      socket: Socket.Socket,
      input: { readonly sessionId: string; readonly query: Record<string, string> },
    ) => Effect.Effect<void>;
  }
>()("t3/fwai/sync/FwaiSyncAgent") {}

export const make = Effect.fn("FwaiSyncAgent.make")(function* (options: FwaiSyncAgentOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pingInterval = Duration.millis(options.pingIntervalMs ?? FWAI_SYNC_AGENT_PING_INTERVAL_MS);
  const idleTimeoutMs = options.idleTimeoutMs ?? FWAI_SYNC_AGENT_IDLE_TIMEOUT_MS;
  const maxPerSession = options.maxPerSession ?? FWAI_SYNC_AGENT_MAX_PER_SESSION;
  const running = yield* Ref.make(new Map<string, number>());
  const knownVersion = yield* Ref.make(Option.none<string>());

  const agentEnv = Object.fromEntries(
    AGENT_ENV_NAMES.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value] as const];
    }),
  );

  // Kept once known: the agent ships in the image and does not change under a running server.
  const agentVersion = Effect.gen(function* () {
    const known = yield* Ref.get(knownVersion);
    if (Option.isSome(known)) return known.value;
    const output = yield* spawner
      .string(ChildProcess.make(options.agentPath, ["version"], { env: agentEnv }))
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError(() => refuse("agent_unavailable", "The sync agent is not installed here.")),
      );
    const version = release(output);
    if (version === undefined) {
      return yield* refuse("agent_unavailable", "The sync agent did not report its version.");
    }
    yield* Ref.set(knownVersion, Option.some(version));
    return version;
  });

  const reserve = (sessionId: string) =>
    Effect.acquireRelease(
      Ref.modify(running, (counts) => {
        const count = counts.get(sessionId) ?? 0;
        if (count >= maxPerSession) return [false, counts] as const;
        return [true, new Map(counts).set(sessionId, count + 1)] as const;
      }),
      (reserved) =>
        reserved
          ? Ref.update(running, (counts) => {
              const next = new Map(counts);
              const count = (next.get(sessionId) ?? 1) - 1;
              if (count <= 0) next.delete(sessionId);
              else next.set(sessionId, count);
              return next;
            })
          : Effect.void,
    );

  const serve: FwaiSyncAgent["Service"]["serve"] = Effect.fn("FwaiSyncAgent.serve")(
    function* (socket, input) {
      // Both ends live in this scope: the connection only runs once the reader is acquired, and
      // closing the reader's scope drops it with 1011 before a refusal's close frame goes out.
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      const send = (message: FwaiSyncAgentServerMessage) => writer.write(JSON.stringify(message));

      const session = Effect.gen(function* () {
        const query = yield* decodeQuery(input.query).pipe(
          Effect.mapError(() =>
            refuse(
              "invalid_request",
              "Expected mutagenVersion, command=synchronizer and an optional logLevel.",
            ),
          ),
        );
        const version = yield* agentVersion;
        if (release(query.mutagenVersion) !== version) {
          return yield* refuse(
            "version_mismatch",
            `This environment runs Mutagen ${version}; the client runs ${query.mutagenVersion}.`,
          );
        }
        if (options.gitActivity?.isBusy() === true) return yield* gitBusy;
        if (!(yield* reserve(input.sessionId))) {
          return yield* refuse(
            "too_many_agents",
            `This session already runs ${maxPerSession} sync agents.`,
          );
        }

        const child = yield* spawner
          .spawn(
            ChildProcess.make(
              options.agentPath,
              [query.command, `--log-level=${query.logLevel ?? "info"}`],
              {
                // Where ssh would start it, so relative sync paths mean the same thing.
                cwd: agentEnv.HOME ?? NodeOS.homedir(),
                env: agentEnv,
                killSignal: "SIGTERM",
                forceKillAfter: "3 seconds",
              },
            ),
          )
          .pipe(
            Effect.mapError(() => refuse("agent_unavailable", "The sync agent could not start.")),
          );

        const stdin = yield* Queue.bounded<Uint8Array, Cause.Done>(16);
        yield* Stream.fromQueue(stdin).pipe(
          Stream.run(child.stdin),
          Effect.ignore,
          Effect.forkScoped,
        );
        const stdout = yield* child.stdout.pipe(
          Stream.runForEach((chunk) => writer.write(chunk)),
          Effect.ignore,
          Effect.forkScoped,
        );
        const stderr = yield* child.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((data) => send({ type: "stderr", data })),
          Effect.ignore,
          Effect.forkScoped,
        );

        let lastHeard = yield* Clock.currentTimeMillis;
        const read = Effect.gen(function* () {
          while (true) {
            const frames = yield* reader.pull;
            lastHeard = yield* Clock.currentTimeMillis;
            for (const frame of frames) {
              if (typeof frame !== "string") {
                yield* Queue.offer(stdin, frame);
                continue;
              }
              const message = decodeClientMessage(frame);
              if (Option.isSome(message) && message.value.type === "eof") {
                yield* Queue.end(stdin);
              }
            }
          }
        }).pipe(Effect.ignore);

        const watch = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(pingInterval);
            const now = yield* Clock.currentTimeMillis;
            if (now - lastHeard >= idleTimeoutMs) {
              return yield* refuse("idle_timeout", "Nothing heard from the client.");
            }
            yield* send({ type: "ping" });
          }
        });

        const exited = Effect.gen(function* () {
          const status = yield* child.exitStatus.pipe(Effect.option);
          // Everything the agent wrote goes out before the exit report.
          yield* Fiber.join(stdout);
          yield* Fiber.join(stderr);
          const exit = Option.getOrUndefined(status);
          yield* send({
            type: "exit",
            code: exit?._tag === "Exited" ? exit.code : null,
            signal: exit?._tag === "Signaled" ? exit.signal : null,
          });
          yield* writer.write(new Socket.CloseEvent(1000));
        });

        // A git command starting here ends the agent; the client retries until it is done.
        const gitStarted =
          options.gitActivity === undefined
            ? Effect.never
            : Effect.callback<never, SyncAgentRefusal>((resume) => {
                const stop = options.gitActivity!.onBusy(() => resume(gitBusy));
                return Effect.sync(stop);
              });

        // A client that goes away ends `read`; closing this scope then stops the agent.
        yield* Effect.raceFirst(
          exited,
          Effect.raceFirst(read, Effect.raceFirst(watch, gitStarted)),
        );
      }).pipe(Effect.scoped);

      yield* session.pipe(
        Effect.catch((cause) =>
          cause._tag === "SyncAgentRefusal"
            ? send({ type: "error", code: cause.code, message: cause.detail }).pipe(
                Effect.andThen(
                  writer.write(
                    new Socket.CloseEvent(FWAI_SYNC_AGENT_CLOSE_CODES[cause.code], cause.code),
                  ),
                ),
                // Wait for the client to take the close; it ends the read with an error.
                Effect.andThen(Effect.forever(reader.pull)),
                Effect.timeout(`${idleTimeoutMs} millis`),
              )
            : Effect.void,
        ),
        Effect.ignore,
      );
    },
    // A client gone before its socket opened has nothing left to hear.
    (effect) => Effect.ignore(effect),
    Effect.scoped,
  );

  return FwaiSyncAgent.of({ serve });
});

const agentPathConfig = Config.NonEmptyString(FWAI_MUTAGEN_AGENT_ENV).pipe(
  Config.withDefault(FWAI_MUTAGEN_AGENT_DEFAULT_PATH),
);

const workspaceRootConfig = Config.option(Config.NonEmptyString(FWAI_SYNC_WORKSPACE_ROOT_ENV));

export const layer = Layer.effect(
  FwaiSyncAgent,
  Effect.gen(function* () {
    const workspaceRoot = yield* workspaceRootConfig;
    const gitActivity = Option.isSome(workspaceRoot)
      ? yield* Effect.acquireRelease(
          Effect.sync(() => watchGitActivity({ workspaceRoot: workspaceRoot.value })),
          (activity) => Effect.sync(() => activity.close()),
        )
      : undefined;
    return yield* make({
      agentPath: yield* agentPathConfig,
      ...(gitActivity === undefined ? {} : { gitActivity }),
    });
  }),
);
