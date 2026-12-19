import type { FwaiSyncBinding, FwaiSyncBindingStatus } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AgentConnection, DialInput } from "./agentTransport.ts";
import { FWAI_SYNC_IGNORES_VERSION } from "../sync/settle/fileClasses.ts";
import type { MutagenEngine } from "./mutagenEngine.ts";
import type { MutagenSession } from "./sessionStatus.ts";
import type { ShimSession } from "./shimServer.ts";
import { type BindingStore, FwaiSyncError, SyncManager } from "./syncManager.ts";

const ENV = "env-1" as FwaiSyncBinding["environmentId"];

const session = (bindingId: string, patch: Partial<MutagenSession> = {}): MutagenSession => ({
  identifier: `sync_${bindingId}`,
  labels: { "fwai-binding": bindingId, "fwai-ignores": FWAI_SYNC_IGNORES_VERSION },
  status: "watching",
  successfulCycles: 1,
  alpha: { connected: true },
  beta: { connected: true },
  ...patch,
});

class FakeEngine implements MutagenEngine {
  version = "0.18.1";
  sessions: Array<MutagenSession> = [];
  calls: Array<string> = [];
  createError: Error | null = null;
  monitors = new Map<string, (session: MutagenSession | null) => void>();

  list = async () => this.sessions;
  create = async (binding: FwaiSyncBinding) => {
    this.calls.push(`create ${binding.id}`);
    if (this.createError) throw this.createError;
    this.sessions.push(session(binding.id, { status: "connecting-beta", successfulCycles: 0 }));
  };
  pause = async (id: string) => void this.calls.push(`pause ${id}`);
  resume = async (id: string) => void this.calls.push(`resume ${id}`);
  terminate = async (id: string) => void this.calls.push(`terminate ${id}`);
  flush = async (id: string) => void this.calls.push(`flush ${id}`);
  monitor = (id: string, onSession: (session: MutagenSession | null) => void) => {
    this.monitors.set(id, onSession);
    return () => this.monitors.delete(id);
  };
  emit(id: string, patch: Partial<MutagenSession>) {
    const next = session(id, patch);
    this.sessions = this.sessions.map((current) =>
      current.labels?.["fwai-binding"] === id ? next : current,
    );
    this.monitors.get(id)?.(next);
  }
}

class MemoryStore implements BindingStore {
  bindings: ReadonlyArray<FwaiSyncBinding> = [];
  load = () => this.bindings;
  save = (bindings: ReadonlyArray<FwaiSyncBinding>) => {
    this.bindings = bindings;
  };
}

const binding = (id: string, patch: Partial<FwaiSyncBinding> = {}): FwaiSyncBinding => ({
  id,
  localPath: `/local/${id}`,
  environmentId: ENV,
  remotePath: `/workspace/${id}`,
  ignores: ["node_modules"],
  uploadLimitBytesPerSecond: null,
  paused: false,
  createdAt: "2026-12-13T00:00:00.000Z",
  initialSyncedAt: "2026-12-13T00:00:01.000Z",
  ...patch,
});

const fakeShim = (bindingId: string) => {
  const closeListeners: Array<() => void> = [];
  const stderr: Array<string> = [];
  let exitCode: number | null = null;
  const shim: ShimSession = {
    invocation: { kind: "agent", bindingId, agentVersion: "0.18.1", logLevel: "info" },
    writeStdout: () => true,
    onDrain: () => undefined,
    writeStderr: (text) => void stderr.push(text),
    exit: (code) => {
      exitCode = code;
      for (const listener of closeListeners.splice(0)) listener();
    },
    onStdin: () => undefined,
    onStdinEnd: () => undefined,
    pauseStdin: () => undefined,
    resumeStdin: () => undefined,
    onClose: (listener) => void closeListeners.push(listener),
  };
  return {
    shim,
    stderr,
    exitCode: () => exitCode,
    close: () => {
      for (const listener of closeListeners.splice(0)) listener();
    },
  };
};

let engine: FakeEngine;
let store: MemoryStore;
let dials: Array<DialInput & { probes: number; closed: string | null }>;
let agentUrl: string | null;
let manager: SyncManager;
let statuses: Array<FwaiSyncBindingStatus>;

const makeManager = () => {
  manager = new SyncManager({
    engine,
    store,
    requestAgentUrl: async () => agentUrl,
    dial: (input) => {
      const record = { ...input, probes: 0, closed: null as string | null };
      dials.push(record);
      const connection: AgentConnection = {
        probe: () => void record.probes++,
        close: (reason) => {
          record.closed = reason;
        },
      };
      return connection;
    },
    checkLocalFolder: (path) => path.startsWith("/local/"),
    newId: () => `id${String(dials.length + store.bindings.length).padStart(8, "0")}`,
    // oxlint-disable-next-line effecttsgo/global-date -- the manager takes a plain clock.
    now: () => new Date("2026-12-13T00:00:00.000Z"),
  });
  manager.subscribe((status) => statuses.push(status));
  return manager;
};

beforeEach(() => {
  vi.useFakeTimers();
  engine = new FakeEngine();
  store = new MemoryStore();
  dials = [];
  agentUrl = "wss://env.example/api/fwai/sync/agent?wsTicket=t";
  statuses = [];
});

afterEach(() => {
  manager?.stop();
  vi.useRealTimers();
});

describe("SyncManager", () => {
  it("creates a binding with the default ignores and starts its session", async () => {
    await makeManager().start();
    const view = await manager.create({
      localPath: "/local/app",
      environmentId: ENV,
      remotePath: "/workspace/app",
    });
    expect(view.status.state).toBe("starting");
    expect(view.binding.ignores).toContain("node_modules");
    expect(store.bindings).toHaveLength(1);
    await vi.runOnlyPendingTimersAsync();
    expect(engine.calls).toEqual([`create ${view.binding.id}`]);
    expect(engine.monitors.has(view.binding.id)).toBe(true);
  });

  it("refuses a folder that is missing or already synced", async () => {
    store.bindings = [binding("aaaaaaaa01")];
    engine.sessions = [session("aaaaaaaa01")];
    await makeManager().start();
    await expect(
      manager.create({ localPath: "/elsewhere", environmentId: ENV, remotePath: "/workspace/x" }),
    ).rejects.toBeInstanceOf(FwaiSyncError);
    await expect(
      manager.create({ localPath: "/local/aaaaaaaa01", environmentId: ENV, remotePath: "/w/y" }),
    ).rejects.toThrow("already synced");
  });

  it("on start, recreates missing sessions and terminates sessions without a binding", async () => {
    store.bindings = [binding("aaaaaaaa01"), binding("bbbbbbbb02")];
    engine.sessions = [session("aaaaaaaa01"), session("cccccccc03")];
    await makeManager().start();
    await vi.runOnlyPendingTimersAsync();
    expect(engine.calls).toEqual(["terminate cccccccc03", "create bbbbbbbb02"]);
    expect(manager.status("aaaaaaaa01").state).toBe("synced");
  });

  it("retries creating a session with backoff and shows why it failed", async () => {
    store.bindings = [binding("aaaaaaaa01")];
    engine.createError = new Error("unable to connect to beta");
    await makeManager().start();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.status("aaaaaaaa01")).toMatchObject({
      state: "error",
      lastError: "unable to connect to beta",
    });
    engine.createError = null;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(engine.calls.filter((call) => call.startsWith("create"))).toHaveLength(2);
    expect(manager.status("aaaaaaaa01").state).toBe("starting");
  });

  it("records the end of the initial upload once the first cycle completes", async () => {
    store.bindings = [binding("aaaaaaaa01", { initialSyncedAt: null })];
    engine.sessions = [session("aaaaaaaa01", { status: "staging-beta", successfulCycles: 0 })];
    await makeManager().start();
    expect(manager.status("aaaaaaaa01").state).toBe("initial-upload");
    engine.emit("aaaaaaaa01", { status: "watching", successfulCycles: 1 });
    expect(store.bindings[0]!.initialSyncedAt).not.toBeNull();
    expect(manager.status("aaaaaaaa01").state).toBe("synced");
  });

  it("reconnects a lost cloud side sooner than Mutagen's 15 s retry, backing off", async () => {
    store.bindings = [binding("aaaaaaaa01")];
    engine.sessions = [session("aaaaaaaa01")];
    await makeManager().start();
    engine.emit("aaaaaaaa01", { status: "connecting-beta", beta: { connected: false } });
    await vi.advanceTimersByTimeAsync(500);
    expect(engine.calls).toEqual(["pause aaaaaaaa01", "resume aaaaaaaa01"]);
    // Our own pause must not read as the user's.
    expect(statuses.map((status) => status.state)).not.toContain("paused");
    engine.emit("aaaaaaaa01", { status: "disconnected", beta: { connected: false } });
    await vi.advanceTimersByTimeAsync(500);
    expect(engine.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(engine.calls).toHaveLength(4);
  });

  it("does not interrupt Mutagen while a shim is dialing", async () => {
    store.bindings = [binding("aaaaaaaa01")];
    engine.sessions = [session("aaaaaaaa01")];
    await makeManager().start();
    const shim = fakeShim("aaaaaaaa01");
    manager.handleShimSession(shim.shim);
    engine.emit("aaaaaaaa01", { status: "connecting-beta", beta: { connected: false } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engine.calls).toEqual([]);
    expect(dials).toHaveLength(1);
  });

  it("bridges a shim to the binding's environment with the agent's version", async () => {
    store.bindings = [binding("aaaaaaaa01", { uploadLimitBytesPerSecond: 1000 })];
    engine.sessions = [session("aaaaaaaa01")];
    await makeManager().start();
    manager.handleShimSession(fakeShim("aaaaaaaa01").shim);
    await vi.advanceTimersByTimeAsync(0);
    expect(dials[0]!.url).toBe(
      "wss://env.example/api/fwai/sync/agent?wsTicket=t&mutagenVersion=0.18.1&command=synchronizer&logLevel=info",
    );
    expect(dials[0]!.limiter.take(2000)).toBeGreaterThan(0);
  });

  it("refuses a shim when the environment is unreachable and says why", async () => {
    store.bindings = [binding("aaaaaaaa01")];
    engine.sessions = [session("aaaaaaaa01", { beta: { connected: false } })];
    await makeManager().start();
    agentUrl = null;
    const shim = fakeShim("aaaaaaaa01");
    manager.handleShimSession(shim.shim);
    await vi.advanceTimersByTimeAsync(0);
    expect(shim.exitCode()).toBe(1);
    expect(shim.stderr.join("")).toContain("not reachable");
    expect(manager.status("aaaaaaaa01").lastError).toContain("not reachable");
  });

  it("refuses shims for unknown bindings and for refused commands", async () => {
    await makeManager().start();
    const unknown = fakeShim("zzzzzzzz99");
    manager.handleShimSession(unknown.shim);
    expect(unknown.exitCode()).toBe(1);
    const probe = fakeShim("aaaaaaaa01");
    manager.handleShimSession({
      ...probe.shim,
      invocation: { kind: "refused", reason: "no uname" },
    });
    expect(probe.stderr).toEqual(["no uname\n"]);
  });

  it("probes live connections and reconnects lost sessions when the network changes", async () => {
    store.bindings = [binding("aaaaaaaa01"), binding("bbbbbbbb02")];
    engine.sessions = [session("aaaaaaaa01"), session("bbbbbbbb02")];
    await makeManager().start();
    manager.handleShimSession(fakeShim("aaaaaaaa01").shim);
    await vi.advanceTimersByTimeAsync(0);
    engine.emit("bbbbbbbb02", { status: "connecting-beta", beta: { connected: false } });
    manager.networkChanged();
    expect(dials[0]!.probes).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.calls).toEqual(["pause bbbbbbbb02", "resume bbbbbbbb02"]);
  });

  it("waits for a reconnecting session within the caller's deadline, then flushes", async () => {
    store.bindings = [binding("aaaaaaaa01")];
    engine.sessions = [session("aaaaaaaa01", { beta: { connected: false } })];
    await makeManager().start();
    const late = manager.flush("aaaaaaaa01", { timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await late).flushed).toBe(false);
    expect(engine.calls).not.toContain("flush aaaaaaaa01");
    const waiting = manager.flush("aaaaaaaa01", { timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    engine.emit("aaaaaaaa01", {});
    await vi.advanceTimersByTimeAsync(0);
    expect((await waiting).flushed).toBe(true);
    expect(engine.calls).toContain("flush aaaaaaaa01");
  });

  it("pauses, resumes and removes without touching either folder", async () => {
    store.bindings = [binding("aaaaaaaa01")];
    engine.sessions = [session("aaaaaaaa01")];
    await makeManager().start();
    manager.handleShimSession(fakeShim("aaaaaaaa01").shim);
    await vi.advanceTimersByTimeAsync(0);
    await manager.pause("aaaaaaaa01");
    expect(store.bindings[0]!.paused).toBe(true);
    expect(manager.status("aaaaaaaa01").state).toBe("paused");
    await manager.resume("aaaaaaaa01");
    expect(store.bindings[0]!.paused).toBe(false);
    await manager.remove("aaaaaaaa01");
    expect(store.bindings).toEqual([]);
    expect(engine.calls).toEqual(["pause aaaaaaaa01", "resume aaaaaaaa01", "terminate aaaaaaaa01"]);
    expect(dials[0]!.closed).toBe("sync was turned off");
    expect(() => manager.status("aaaaaaaa01")).toThrow(FwaiSyncError);
  });

  it("coalesces progress-only updates", async () => {
    store.bindings = [binding("aaaaaaaa01")];
    engine.sessions = [session("aaaaaaaa01")];
    await makeManager().start();
    const staging = (received: number) => ({
      status: "staging-beta",
      beta: { connected: true, stagingProgress: { receivedFiles: received, expectedFiles: 100 } },
    });
    engine.emit("aaaaaaaa01", staging(1));
    const before = statuses.length;
    for (let received = 2; received < 50; received++) engine.emit("aaaaaaaa01", staging(received));
    expect(statuses.length).toBe(before);
    await vi.advanceTimersByTimeAsync(250);
    expect(statuses.length).toBe(before + 1);
    expect(statuses.at(-1)!.pendingFiles).toBe(51);
  });
});
