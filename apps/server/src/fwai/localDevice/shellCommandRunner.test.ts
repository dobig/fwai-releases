// fwai: the shell runner against real shells, in a throwaway home: exit codes, output without
// login-file noise, the slow-login fallback, cwd rules, and ending a command's whole tree. Runs on
// macOS and Linux; the PowerShell wrapping runs too wherever pwsh is installed.
// oxlint-disable effecttsgo/node-builtin-import -- Builds a throwaway home with login files and reads the pid files commands write.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import {
  type FwaiLocalExecRequest,
  type FwaiLocalSyncedFolder,
  FwaiLocalExecutionId,
  RunId,
  ThreadId,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import type { LocalCommandFailure } from "./LocalCommandRunner.ts";
import { type FwaiLocalExecPlatform, macosLocalExecPlatform } from "./localExecPlatform.ts";
import { windowsLocalExecPlatform } from "./localExecWindows.ts";
import * as ShellCommandRunner from "./shellCommandRunner.ts";

// The macOS adapters; zsh where it exists (macOS), else bash, so Linux CI runs them too.
// Windows has neither and skips.
const SHELL = ["/bin/zsh", "/bin/bash"].find((path) => NodeFS.existsSync(path));
const LOGIN_FILES = [".zprofile", ".bash_profile", ".profile"];
const SETSID = ["/usr/bin/setsid", "/bin/setsid"].find((path) => NodeFS.existsSync(path));
const PWSH = ["/usr/bin/pwsh", "/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh"].find((path) =>
  NodeFS.existsSync(path),
);

let home = "";
beforeEach(() => {
  home = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-exec-")));
  NodeFS.mkdirSync(NodePath.join(home, "bin"));
  NodeFS.writeFileSync(NodePath.join(home, "bin", "fwai-test-tool"), "#!/bin/sh\necho tool ok\n", {
    mode: 0o755,
  });
});
afterEach(() => {
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const writeLoginFiles = (content: string) => {
  for (const file of LOGIN_FILES) NodeFS.writeFileSync(NodePath.join(home, file), content);
};

let executions = 0;
const request = (command: string, extra: Partial<FwaiLocalExecRequest> = {}) =>
  ({
    executionId: FwaiLocalExecutionId.make(`exec-${++executions}`),
    threadId: ThreadId.make("thread-main"),
    runId: RunId.make("run-main"),
    command,
    base: { type: "home" },
    timeoutMs: 60_000,
    ...extra,
  }) satisfies FwaiLocalExecRequest;

const makeRunner = (
  options: {
    readonly platform?: FwaiLocalExecPlatform;
    readonly loginStartupTimeout?: Duration.Input;
  } = {},
) =>
  ShellCommandRunner.make({
    platform: options.platform ?? macosLocalExecPlatform({ shellPath: SHELL! }),
    home,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, LANG: "en_US.UTF-8" },
    ...(options.loginStartupTimeout === undefined
      ? {}
      : { loginStartupTimeout: options.loginStartupTimeout }),
  });

type Runner = Effect.Success<ReturnType<typeof makeRunner>>;

const run = (
  runner: Runner,
  req: FwaiLocalExecRequest,
  options: {
    readonly syncedFolders?: ReadonlyArray<FwaiLocalSyncedFolder>;
    readonly onOutput?: (text: string) => Effect.Effect<void>;
  } = {},
) => {
  const seen = { stdout: "", stderr: "", started: [] as Array<string> };
  return runner
    .run({
      request: req,
      environmentId: EnvironmentId.make("env-cloud"),
      syncedFolders: options.syncedFolders ?? [],
      started: (cwd) => Effect.sync(() => seen.started.push(cwd)),
      output: (stream, data) =>
        Effect.sync(() => {
          seen[stream] += data;
        }).pipe(Effect.andThen(options.onOutput?.(data) ?? Effect.void)),
    })
    .pipe(Effect.map((exit) => ({ ...exit, ...seen })));
};

const failureOf = (exit: Exit.Exit<unknown, LocalCommandFailure>) =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? (exit.cause.reasons[0].error as LocalCommandFailure)
    : null;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const readPid = (file: string) =>
  Number(NodeFS.readFileSync(NodePath.join(home, file), "utf8").trim());

/** Waits for `ready` in the output, then interrupts the run as a timeout or cancel would. */
const interruptWhenReady = (runner: Runner, req: FwaiLocalExecRequest) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    let output = "";
    const fiber = yield* run(runner, req, {
      onOutput: (text) => {
        output += text;
        return output.includes("ready") ? Deferred.succeed(ready, undefined) : Effect.void;
      },
    }).pipe(Effect.forkChild);
    yield* Deferred.await(ready);
    yield* Fiber.interrupt(fiber);
  });

describe.skipIf(SHELL === undefined)("shell command runner", () => {
  it.live("reports the exit code and output, without what login files print", () =>
    Effect.gen(function* () {
      writeLoginFiles('echo BANNER\necho BANNER-ERR >&2\nexport PATH="$HOME/bin:$PATH"\n');
      const runner = yield* makeRunner();
      const result = yield* run(runner, request("echo out; echo err >&2; fwai-test-tool; exit 3"));
      assert.strictEqual(result.exitCode, 3);
      assert.isNull(result.signal);
      assert.strictEqual(result.stdout, "out\ntool ok\n");
      assert.strictEqual(result.stderr, "err\n");
      assert.deepStrictEqual(result.started, [home]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("runs a quick command once, even when it exits before its marker is read", () =>
    Effect.gen(function* () {
      writeLoginFiles("echo BANNER\n");
      const runner = yield* makeRunner();
      for (let index = 0; index < 5; index++) {
        yield* run(runner, request('echo x >> "$HOME/runs"'));
      }
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(home, "runs"), "utf8"),
        "x\nx\nx\nx\nx\n",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("waits for the output's marker even when the error stream's arrives first", () =>
    Effect.gen(function* () {
      writeLoginFiles('export PATH="$HOME/bin:$PATH"\n');
      const mac = macosLocalExecPlatform({ shellPath: SHELL! });
      const runner = yield* makeRunner({
        platform: {
          ...mac,
          shell: {
            ...mac.shell,
            invocation: (input) => {
              const invocation = mac.shell.invocation(input);
              const script = invocation.args.indexOf("-c") + 1;
              return {
                ...invocation,
                args: invocation.args.map((arg, index) =>
                  index === script ? `printf '%s' '${input.marker}' >&2; sleep 0.2; ${arg}` : arg,
                ),
              };
            },
          },
        },
      });
      const result = yield* run(runner, request('echo x >> "$HOME/runs"; fwai-test-tool'));
      assert.strictEqual(result.stdout, "tool ok\n");
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(home, "runs"), "utf8"), "x\n");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("falls back to the last login PATH when login files are slow", () =>
    Effect.gen(function* () {
      writeLoginFiles('export PATH="$HOME/bin:$PATH"\n');
      const runner = yield* makeRunner({ loginStartupTimeout: Duration.millis(1500) });
      assert.strictEqual((yield* run(runner, request("fwai-test-tool"))).stdout, "tool ok\n");

      writeLoginFiles('echo BANNER\nsleep 30\nexport PATH="$HOME/bin:$PATH"\n');
      const slow = yield* run(runner, request('echo x >> "$HOME/runs"; fwai-test-tool'));
      assert.strictEqual(slow.exitCode, 0);
      assert.strictEqual(slow.stdout, "tool ok\n");
      assert.deepStrictEqual(slow.started, [home]);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(home, "runs"), "utf8"), "x\n");
      // Remembered: the next command skips the login files at once.
      const next = yield* run(runner, request("fwai-test-tool")).pipe(Effect.timeout("1 second"));
      assert.strictEqual(next.stdout, "tool ok\n");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reports the signal that ended the shell", () =>
    Effect.gen(function* () {
      const runner = yield* makeRunner();
      const result = yield* run(runner, request("kill -USR1 $$"));
      assert.strictEqual(result.signal, "SIGUSR1");
      assert.strictEqual(result.exitCode, 128 + NodeOS.constants.signals.SIGUSR1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("ends the command's children and grandchildren when it is stopped", () =>
    Effect.gen(function* () {
      const runner = yield* makeRunner();
      yield* interruptWhenReady(
        runner,
        request(
          [
            `sh -c 'sleep 60 & echo $! > "$HOME/grandchild.pid"; wait' &`,
            `echo $! > "$HOME/child.pid"`,
            `while [ ! -s "$HOME/grandchild.pid" ]; do sleep 0.05; done`,
            "echo ready",
            "wait",
          ].join("\n"),
        ),
      );
      assert.isFalse(isAlive(readPid("child.pid")), "child");
      assert.isFalse(isAlive(readPid("grandchild.pid")), "grandchild");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("kills a command that ignores SIGTERM after the grace period", () =>
    Effect.gen(function* () {
      const mac = macosLocalExecPlatform({ shellPath: SHELL! });
      const runner = yield* makeRunner({
        platform: {
          ...mac,
          processTree: {
            spawnOptions: {
              ...mac.processTree.spawnOptions,
              forceKillAfter: Duration.millis(300),
            },
          },
        },
      });
      yield* interruptWhenReady(
        runner,
        request(
          `trap '' TERM; echo $$ > "$HOME/shell.pid"; echo ready; while :; do sleep 0.1; done`,
        ),
      );
      assert.isFalse(isAlive(readPid("shell.pid")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(SETSID === undefined)(
    "leaves work the command detached from itself running after it exits",
    () =>
      Effect.gen(function* () {
        const runner = yield* makeRunner();
        const result = yield* run(
          runner,
          request(
            [
              `${SETSID} sh -c 'echo $$ > "$HOME/daemon.pid"; exec sleep 30' </dev/null >/dev/null 2>&1 &`,
              `while [ ! -s "$HOME/daemon.pid" ]; do sleep 0.05; done`,
              "echo started",
            ].join("\n"),
          ),
        );
        assert.strictEqual(result.exitCode, 0);
        const daemon = readPid("daemon.pid");
        try {
          assert.isTrue(isAlive(daemon), "a daemon outlives the command that started it");
        } finally {
          process.kill(daemon, "SIGKILL");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("never waits on input or a prompt", () =>
    Effect.gen(function* () {
      const runner = yield* makeRunner();
      const result = yield* run(
        runner,
        request(
          'cat; read line; echo "read=$? CI=$CI prompt=$GIT_TERMINAL_PROMPT pager=$PAGER"; git -C "$HOME" log 2>/dev/null; echo done',
        ),
      ).pipe(Effect.timeout("10 seconds"));
      assert.strictEqual(result.stdout, "read=1 CI=true prompt=0 pager=cat\ndone\n");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("resolves cwd against the synced folder, `~` and absolute paths", () =>
    Effect.gen(function* () {
      const folder = NodePath.join(home, "我的 项目");
      NodeFS.mkdirSync(NodePath.join(folder, "packages", "web app"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(home, "草稿 1"));
      const synced = [{ bindingId: "bindingapp01", remotePath: "/home/me/app", localPath: folder }];
      const runner = yield* makeRunner();
      const pwd = (extra: Partial<FwaiLocalExecRequest>) =>
        run(runner, request("pwd", extra), { syncedFolders: synced }).pipe(
          Effect.map((result) => {
            assert.deepStrictEqual(result.started, [result.stdout.trim()]);
            return result.stdout.trim();
          }),
        );
      const binding = (subPath: string) => ({
        type: "binding" as const,
        bindingId: "bindingapp01",
        subPath,
      });

      assert.strictEqual(yield* pwd({ base: binding("") }), folder);
      assert.strictEqual(
        yield* pwd({ base: binding(""), cwd: "packages/web app" }),
        NodePath.join(folder, "packages", "web app"),
      );
      assert.strictEqual(
        yield* pwd({ base: binding("packages"), cwd: "web app" }),
        NodePath.join(folder, "packages", "web app"),
      );
      assert.strictEqual(yield* pwd({ cwd: "我的 项目" }), folder);
      assert.strictEqual(
        yield* pwd({ base: binding(""), cwd: "~/草稿 1" }),
        NodePath.join(home, "草稿 1"),
      );
      assert.strictEqual(yield* pwd({ base: binding(""), cwd: "~" }), home);
      assert.strictEqual(yield* pwd({ cwd: folder }), folder);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("fails to spawn, saying why, when the directory is not there", () =>
    Effect.gen(function* () {
      NodeFS.writeFileSync(NodePath.join(home, "a file"), "");
      const runner = yield* makeRunner();
      const missing = failureOf(
        yield* Effect.exit(run(runner, request("pwd", { cwd: "no such dir" }))),
      );
      assert.strictEqual(missing?.code, "spawn_failed");
      assert.include(missing?.message, NodePath.join(home, "no such dir"));

      const notDirectory = failureOf(
        yield* Effect.exit(run(runner, request("pwd", { cwd: "a file" }))),
      );
      assert.strictEqual(notDirectory?.code, "spawn_failed");

      const unsynced = failureOf(
        yield* Effect.exit(
          run(
            runner,
            request("pwd", { base: { type: "binding", bindingId: "gonebinding", subPath: "" } }),
          ),
        ),
      );
      assert.strictEqual(unsynced?.code, "spawn_failed");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("prelude filter", () => {
  it("drops everything before the marker, split across chunks, and keeps the PATH", () => {
    const filter = new ShellCommandRunner.PreludeFilter("<M>", true);
    assert.strictEqual(filter.push("banner\n<"), "");
    assert.strictEqual(filter.push("M>/usr/bin:/b"), "");
    assert.strictEqual(filter.push("in<M>hello"), "hello");
    assert.strictEqual(filter.path, "/usr/bin:/bin");
    assert.strictEqual(filter.push(" <M> again"), " <M> again");
  });
});

/** Windows' PowerShell wrapping, run by a real pwsh with this host's paths and process group. */
describe.skipIf(PWSH === undefined)("PowerShell command runner", () => {
  const powershell = (): FwaiLocalExecPlatform => {
    const posix = macosLocalExecPlatform({ shellPath: "/bin/sh" });
    return {
      ...windowsLocalExecPlatform({ powershellPath: PWSH! }),
      processTree: posix.processTree,
      paths: posix.paths,
    };
  };
  const runPwsh = (command: string) =>
    Effect.gen(function* () {
      const runner = yield* makeRunner({ platform: powershell() });
      return yield* run(runner, request(command));
    }).pipe(Effect.provide(NodeServices.layer));

  it.live("reports `$LASTEXITCODE`, PowerShell's own errors and `exit`", () =>
    Effect.gen(function* () {
      const exitOf = (command: string) => runPwsh(command).pipe(Effect.map((r) => r.exitCode));
      assert.strictEqual(yield* exitOf("Write-Output ok"), 0);
      assert.strictEqual(yield* exitOf("sh -c 'exit 3'"), 3);
      assert.strictEqual(yield* exitOf("sh -c 'exit 3'; Write-Output after"), 0);
      assert.strictEqual(yield* exitOf("Get-Item /no/such/path"), 1);
      assert.strictEqual(yield* exitOf("exit 7"), 7);
      assert.strictEqual(
        yield* exitOf("if (Get-Command no-such-tool -ErrorAction SilentlyContinue) { 1 }"),
        0,
      );
      const thrown = yield* runPwsh("throw 'went wrong'");
      assert.strictEqual(thrown.exitCode, 1);
      assert.include(thrown.stderr, "went wrong");
      const unparsable = yield* runPwsh("Write-Output (");
      assert.strictEqual(unparsable.exitCode, 1);
      assert.notStrictEqual(unparsable.stderr, "");
    }),
  );

  it.live("passes quotes and non-ASCII through untouched, as UTF-8", () =>
    Effect.gen(function* () {
      const result = yield* runPwsh(
        `Write-Output "it's ‘curly’ ""double"" 中文 $(1 + 1)"; sh -c "printf '原生 %s\\n' ok"`,
      );
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(result.stdout, `it's ‘curly’ "double" 中文 2\n原生 ok\n`);
      assert.strictEqual(result.stderr, "");
      assert.deepStrictEqual(result.started, [home]);
    }),
  );

  it.live("never waits on input or a prompt, and hides how the command arrived", () =>
    Effect.gen(function* () {
      const result = yield* runPwsh(
        "Write-Output \"CI=$env:CI prompt=$env:GIT_TERMINAL_PROMPT carrier=$([string]::IsNullOrEmpty($env:FWAI_LOCAL_EXEC_COMMAND))\"; Read-Host 'name'",
      ).pipe(Effect.timeout("20 seconds"));
      assert.strictEqual(result.stdout, "CI=true prompt=0 carrier=True\n");
      assert.strictEqual(result.exitCode, 1);
    }),
  );
});
