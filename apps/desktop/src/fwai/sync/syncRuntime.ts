// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Writes the shim files, watches network interfaces and wires the sync manager's Node plumbing.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  FwaiSyncBinding,
  type FwaiSyncBindingStatus,
  type FwaiSyncEvent,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { dialAgent, FAILURE_EXIT_CODE } from "./agentTransport.ts";
import { makeMutagenEngine, readMutagenVersion, startMutagenDaemon } from "./mutagenEngine.ts";
import {
  renderShimLauncher,
  renderShimScript,
  SHIM_SOCKET_ENV,
  SHIM_TOKEN_ENV,
} from "./sshShim.ts";
import { startShimServer } from "./shimServer.ts";
import { BindingSafety } from "./bindingSafety.ts";
import { deviceLabel, resolveConflicts } from "./conflictResolver.ts";
import { systemComputerName } from "./deviceName.ts";
import { watchLocalFolder } from "./localWatcher.ts";
import { makeSafetyStore } from "./safetyStore.ts";
import { type BindingStore, SyncManager } from "./syncManager.ts";

const NETWORK_POLL_MS = 3_000;
// macOS and Linux cap a Unix socket path near 104 bytes.
const SOCKET_PATH_MAX = 100;

const makeBindingStore = (path: string): BindingStore => {
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(FwaiSyncBinding)));
  return {
    load: () => {
      try {
        return decode(NodeFS.readFileSync(path, "utf8"));
      } catch {
        return [];
      }
    },
    save: (bindings) => {
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${process.pid}.tmp`;
      NodeFS.writeFileSync(temporary, `${JSON.stringify(bindings, null, 2)}\n`, { mode: 0o600 });
      NodeFS.renameSync(temporary, path);
    },
  };
};

const writeExecutable = (path: string, content: string) => {
  NodeFS.writeFileSync(path, content, { mode: 0o755 });
  NodeFS.chmodSync(path, 0o755);
};

const networkSignature = () =>
  Object.entries(NodeOS.networkInterfaces())
    .flatMap(([name, addresses]) =>
      (addresses ?? [])
        .filter((address) => !address.internal)
        .map((address) => `${name}/${address.address}`),
    )
    .toSorted()
    .join(",");

const newBindingId = () => NodeCrypto.randomBytes(10).toString("hex");

const DAEMON_SOCKET_SUFFIX = NodePath.join("daemon", "daemon.sock");

/**
 * Mutagen puts its daemon socket at `<data dir>/daemon/daemon.sock` and cannot move it, so a deep
 * state directory (a dev worktree, a long home path) leaves the daemon unable to bind. Such a data
 * directory is reached through a stable short link in an owner-only directory under tmpdir; the
 * sessions themselves stay in the real directory.
 */
export const resolveMutagenDataDirectory = (syncDir: string, tmpDir = NodeOS.tmpdir()): string => {
  const real = NodePath.join(syncDir, "mutagen");
  NodeFS.mkdirSync(real, { recursive: true, mode: 0o700 });
  if (Buffer.byteLength(NodePath.join(real, DAEMON_SOCKET_SUFFIX)) <= SOCKET_PATH_MAX) return real;
  const uid = process.getuid?.() ?? 0;
  const linkDir = NodePath.join(tmpDir, `fwai-sync-${uid}`);
  NodeFS.mkdirSync(linkDir, { recursive: true, mode: 0o700 });
  const owned = NodeFS.lstatSync(linkDir);
  if (!owned.isDirectory() || owned.uid !== uid || (owned.mode & 0o077) !== 0) {
    throw new Error(`${linkDir} is not a private directory of this user.`);
  }
  const hash = NodeCrypto.createHash("sha256").update(real).digest("hex").slice(0, 12);
  const link = NodePath.join(linkDir, hash);
  let target: string | null = null;
  try {
    target = NodeFS.readlinkSync(link);
  } catch {
    // Missing; created below.
  }
  if (target !== real) {
    NodeFS.rmSync(link, { force: true });
    NodeFS.symlinkSync(real, link);
  }
  if (Buffer.byteLength(NodePath.join(link, DAEMON_SOCKET_SUFFIX)) > SOCKET_PATH_MAX) {
    throw new Error("No short enough directory for Mutagen's daemon socket.");
  }
  return link;
};

export interface SyncRuntimeInput {
  readonly platform: NodeJS.Platform;
  /** Holds Mutagen's data directory, the shim files and the bindings; owner-only. */
  readonly syncDir: string;
  readonly daemonLogPath: string;
  readonly binary: string;
  /** Runs the shim script in Node mode (the desktop's own executable). */
  readonly nodeExecutable: string;
  readonly requestAgentUrl: (environmentId: string) => Promise<string | null>;
  readonly onStatus: (status: FwaiSyncBindingStatus) => void;
  readonly onBindingsChanged: () => void;
  readonly onEvent?: (event: FwaiSyncEvent) => void;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
}

export interface SyncRuntime {
  readonly manager: SyncManager;
  readonly version: string;
  readonly daemonPid: number | undefined;
  readonly stop: () => Promise<void>;
}

/** Starts the shim socket, Mutagen's daemon and the manager; `stop` undoes all three. */
export const startSyncRuntime = async (input: SyncRuntimeInput): Promise<SyncRuntime> => {
  const { binary } = input;
  const { syncDir } = input;
  const binDir = NodePath.join(syncDir, "bin");
  NodeFS.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(syncDir, 0o700);
  let socketPath = NodePath.join(syncDir, "shim.sock");
  if (Buffer.byteLength(socketPath) > SOCKET_PATH_MAX) {
    socketPath = NodePath.join(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-")),
      "shim.sock",
    );
  }
  const scriptPath = NodePath.join(binDir, "fwai-sync-shim.cjs");
  NodeFS.writeFileSync(scriptPath, renderShimScript(), { mode: 0o600 });
  for (const tool of ["ssh", "scp"] as const) {
    writeExecutable(
      NodePath.join(binDir, tool),
      renderShimLauncher({ tool, nodeExecutable: input.nodeExecutable, scriptPath }),
    );
  }
  const token = NodeCrypto.randomBytes(32).toString("hex");
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...inherited } = process.env;
  const cliEnv: NodeJS.ProcessEnv = {
    ...inherited,
    MUTAGEN_DATA_DIRECTORY: resolveMutagenDataDirectory(syncDir),
    MUTAGEN_DISABLE_AUTOSTART: "1",
  };
  // Only the daemon runs the shim, so only it gets the socket and token.
  const daemonEnv: NodeJS.ProcessEnv = {
    ...cliEnv,
    MUTAGEN_SSH_PATH: binDir,
    [SHIM_SOCKET_ENV]: socketPath,
    [SHIM_TOKEN_ENV]: token,
  };
  const cli = { binary, env: cliEnv };
  const version = await readMutagenVersion(cli);
  let current: SyncManager | null = null;
  const shimServer = await startShimServer({
    platform: input.platform,
    socketPath,
    token,
    onSession: (session) => {
      if (current === null) {
        session.writeStderr("fwai sync: not ready\n");
        session.exit(FAILURE_EXIT_CODE);
      } else current.handleShimSession(session);
    },
  });
  const daemon = await startMutagenDaemon({
    cli: { binary, env: daemonEnv },
    logPath: input.daemonLogPath,
  }).catch(async (error: unknown) => {
    await shimServer.close();
    throw error;
  });
  const device = deviceLabel(systemComputerName());
  const created = new SyncManager({
    engine: makeMutagenEngine(cli, version),
    store: makeBindingStore(NodePath.join(syncDir, "bindings.json")),
    requestAgentUrl: input.requestAgentUrl,
    dial: dialAgent,
    checkLocalFolder: (path) => {
      try {
        return NodePath.isAbsolute(path) && NodeFS.statSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    newId: newBindingId,
    log: input.log,
    safety: {
      store: makeSafetyStore(NodePath.join(syncDir, "safety")),
      make: (controls, savedTree) =>
        new BindingSafety(controls, {
          watch: watchLocalFolder,
          resolve: resolveConflicts,
          device,
          savedTree,
        }),
    },
  });
  created.subscribe(input.onStatus);
  created.onBindingsChanged(input.onBindingsChanged);
  if (input.onEvent !== undefined) created.subscribeEvents(input.onEvent);
  current = created;
  await created.start();
  let signature = networkSignature();
  const poll = setInterval(() => {
    const next = networkSignature();
    if (next === signature) return;
    signature = next;
    created.networkChanged();
  }, NETWORK_POLL_MS);
  return {
    manager: created,
    version,
    daemonPid: daemon.pid,
    stop: async () => {
      clearInterval(poll);
      await created
        .prepareStop()
        .catch((error: unknown) =>
          input.log("pausing sync sessions at quit failed", { error: String(error) }),
        );
      created.stop();
      await daemon.stop();
      await shimServer.close();
    },
  };
};
