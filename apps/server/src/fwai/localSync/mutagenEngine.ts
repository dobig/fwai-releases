// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error -- Owns the Mutagen daemon child and streams `sync monitor` output line by line.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { FwaiSyncBinding } from "@t3tools/contracts";

import {
  FWAI_SYNC_EPHEMERAL_IGNORES,
  FWAI_SYNC_IGNORES_VERSION,
} from "../sync/settle/fileClasses.ts";
import { decodeMutagenSessionList, type MutagenSession } from "./sessionStatus.ts";
import { hostForBinding } from "./shimProtocol.ts";

const BINDING_LABEL = "fwai-binding";
/** Which set of built-in ignores the session was made with (`FWAI_SYNC_IGNORES_VERSION`). */
export const IGNORES_LABEL = "fwai-ignores";
const COMMAND_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 120_000;
const FLUSH_TIMEOUT_MS = 120_000;
const DAEMON_READY_TIMEOUT_MS = 15_000;
// The desktop gives its local server 5 s to exit, so the daemon gets 2 s before it is killed.
const DAEMON_STOP_GRACE_MS = 2_000;

/** What the manager needs from Mutagen; the real one drives the CLI, tests use a fake. */
export interface MutagenEngine {
  readonly version: string;
  readonly list: () => Promise<ReadonlyArray<MutagenSession>>;
  readonly create: (binding: FwaiSyncBinding) => Promise<void>;
  readonly pause: (bindingId: string) => Promise<void>;
  readonly resume: (bindingId: string) => Promise<void>;
  readonly terminate: (bindingId: string) => Promise<void>;
  readonly flush: (bindingId: string) => Promise<void>;
  /** Asks for a cycle without waiting for it (the local side is not watched by Mutagen). */
  readonly trigger?: (bindingId: string) => Promise<void>;
  /** Forgets the session's history: the next cycle merges both sides as if new. */
  readonly reset?: (bindingId: string) => Promise<void>;
  /** Streams the binding's session on every change until stopped or the session goes away. */
  readonly monitor: (
    bindingId: string,
    onSession: (session: MutagenSession | null) => void,
    onExit: () => void,
  ) => () => void;
}

class MutagenCommandError extends Error {
  readonly args: ReadonlyArray<string>;
  readonly output: string;

  constructor(args: ReadonlyArray<string>, output: string) {
    super(lastErrorLine(output) ?? `mutagen ${args[0] ?? ""} ${args[1] ?? ""} failed`);
    this.args = args;
    this.output = output;
  }
}

/** Mutagen prints progress lines with carriage returns; the useful part is its `Error:` line. */
const lastErrorLine = (output: string) => {
  const lines = output
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const error = lines.findLast((line) => line.startsWith("Error:"));
  return (error ?? lines.at(-1))?.replace(/^Error:\s*/, "");
};

const selector = (bindingId: string) => ["--label-selector", `${BINDING_LABEL}=${bindingId}`];

export const createArgs = (binding: FwaiSyncBinding): Array<string> => [
  "sync",
  "create",
  "--no-global-configuration",
  "--name",
  `fwai-${binding.id}`,
  "--label",
  `${BINDING_LABEL}=${binding.id}`,
  "--label",
  `${IGNORES_LABEL}=${FWAI_SYNC_IGNORES_VERSION}`,
  "--sync-mode",
  "two-way-safe",
  "--permissions-mode",
  "portable",
  "--default-file-mode",
  "0644",
  "--default-directory-mode",
  "0755",
  // `.git` is synced; the cloud is git's authority and conflict handling settles its clashes.
  "--no-ignore-vcs",
  // The app watches the local folder itself and asks for cycles, so mass deletions can be held
  // back before Mutagen sees them.
  "--watch-mode-alpha",
  "no-watch",
  // Locks and scratch files are one machine's business: a git lock synced would stop the other
  // side's git, and the environment turns sync away while it sees one (fileClasses.ts).
  ...FWAI_SYNC_EPHEMERAL_IGNORES.flatMap((pattern) => ["--ignore", pattern]),
  ...binding.ignores.flatMap((pattern) => ["--ignore", pattern]),
  ...(binding.paused ? ["--paused"] : []),
  binding.localPath,
  `${hostForBinding(binding.id)}:${binding.remotePath}`,
];

export interface MutagenCliOptions {
  readonly binary: string;
  readonly env: NodeJS.ProcessEnv;
  /** Ties the long-lived daemon and monitor children to this server's life (Windows' job). */
  readonly holdForServerLifetime?: ((pid: number) => void) | undefined;
}

const run = (
  options: MutagenCliOptions,
  args: ReadonlyArray<string>,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      options.binary,
      args,
      { env: options.env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new MutagenCommandError(args, `${stdout}\n${stderr}\n${error.message}`));
        else resolve(stdout);
      },
    );
  });

export const readMutagenVersion = async (options: MutagenCliOptions) =>
  (await run(options, ["version"])).trim();

export const makeMutagenEngine = (options: MutagenCliOptions, version: string): MutagenEngine => ({
  version,
  list: async () =>
    decodeMutagenSessionList(
      await run(options, [
        "sync",
        "list",
        "--label-selector",
        BINDING_LABEL,
        "--template",
        "{{json .}}",
      ]).then((out) => out.trim() || "[]"),
    ).filter((session) => session.labels?.[BINDING_LABEL] !== undefined),
  create: async (binding) => {
    await run(options, createArgs(binding), CREATE_TIMEOUT_MS);
  },
  pause: async (bindingId) => {
    await run(options, ["sync", "pause", ...selector(bindingId)]);
  },
  resume: async (bindingId) => {
    await run(options, ["sync", "resume", ...selector(bindingId)]);
  },
  terminate: async (bindingId) => {
    await run(options, ["sync", "terminate", ...selector(bindingId)]);
  },
  flush: async (bindingId) => {
    await run(options, ["sync", "flush", ...selector(bindingId)], FLUSH_TIMEOUT_MS);
  },
  trigger: async (bindingId) => {
    await run(options, ["sync", "flush", "--skip-wait", ...selector(bindingId)]);
  },
  reset: async (bindingId) => {
    await run(options, ["sync", "reset", ...selector(bindingId)]);
  },
  monitor: (bindingId, onSession, onExit) => {
    const child = NodeChildProcess.spawn(
      options.binary,
      ["sync", "monitor", ...selector(bindingId), "--template", "{{json .}}"],
      { env: options.env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    if (child.pid !== undefined) options.holdForServerLifetime?.(child.pid);
    let buffered = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
        if (!line.startsWith("[")) continue;
        try {
          onSession(decodeMutagenSessionList(line)[0] ?? null);
        } catch {
          // A line from a newer Mutagen we cannot read; the next one may be fine.
        }
      }
    });
    child.on("error", () => undefined);
    child.on("exit", onExit);
    return () => {
      child.removeAllListeners("exit");
      child.kill();
    };
  },
});

/** The daemon child we started; `stop` asks it to stop, then signals the PID we hold. */
export interface MutagenDaemon {
  readonly pid: number | undefined;
  readonly stop: () => Promise<void>;
}

export const startMutagenDaemon = async (input: {
  readonly cli: MutagenCliOptions;
  readonly logPath: string;
}): Promise<MutagenDaemon> => {
  // A daemon left behind by a crashed run holds the data directory's lock.
  await run(input.cli, ["daemon", "stop"]).catch(() => undefined);
  NodeFS.mkdirSync(NodePath.dirname(input.logPath), { recursive: true });
  const log = NodeFS.openSync(input.logPath, "a");
  const child = NodeChildProcess.spawn(input.cli.binary, ["daemon", "run"], {
    env: input.cli.env,
    stdio: ["ignore", log, log],
    windowsHide: true,
  });
  NodeFS.closeSync(log);
  // Before it is ready, so the ssh shims it starts for sessions are born inside the job.
  if (child.pid !== undefined) input.cli.holdForServerLifetime?.(child.pid);
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  child.on("error", () => {
    exited = true;
  });
  const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
  while (true) {
    if (exited) throw new Error(`The Mutagen daemon exited at start; see ${input.logPath}.`);
    const ready = await run(input.cli, ["sync", "list", "--template", "{{len .}}"], 5_000).then(
      () => true,
      () => false,
    );
    if (ready) break;
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`The Mutagen daemon did not start; see ${input.logPath}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return {
    pid: child.pid,
    stop: async () => {
      if (exited) return;
      const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      // One grace for both the stop command and the exit, not one after the other.
      void run(input.cli, ["daemon", "stop"], DAEMON_STOP_GRACE_MS).catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopped = await Promise.race([
        gone.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), DAEMON_STOP_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
      if (!stopped && !exited) child.kill("SIGKILL");
    },
  };
};
