import type { FwaiSyncBinding, FwaiSyncBindingStatus, FwaiSyncHold } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { BindingSafety, SafetyControls } from "./bindingSafety.ts";
import type { MutagenEngine } from "./mutagenEngine.ts";
import { memorySafetyStore } from "./safetyStore.ts";
import type { DialInput } from "./agentTransport.ts";
import type { MutagenSession } from "./sessionStatus.ts";
import type { ShimSession } from "./shimServer.ts";
import { type BindingStore, SyncManager } from "./syncManager.ts";

const ID = "aaaaaaaa01";

const session = (patch: Partial<MutagenSession> = {}): MutagenSession => ({
  identifier: `sync_${ID}`,
  labels: { "fwai-binding": ID },
  status: "watching",
  successfulCycles: 1,
  alpha: { connected: true },
  beta: { connected: true },
  ...patch,
});

const binding: FwaiSyncBinding = {
  id: ID,
  localPath: `/local/${ID}`,
  environmentId: "env-1" as FwaiSyncBinding["environmentId"],
  remotePath: "/workspace/app",
  ignores: [],
  uploadLimitBytesPerSecond: null,
  paused: false,
  createdAt: "2026-12-13T00:00:00.000Z",
  initialSyncedAt: "2026-12-13T00:00:01.000Z",
};

/** A stand-in for the safety layer whose hold the test sets. */
class FakeSafety {
  heldFor: FwaiSyncHold | null = null;
  started = false;
  closed = false;
  sessions = 0;
  readonly controls: SafetyControls;
  readonly savedTree: ReadonlyArray<string> | null;
  constructor(controls: SafetyControls, savedTree: ReadonlyArray<string> | null) {
    this.controls = controls;
    this.savedTree = savedTree;
  }
  start = () => void (this.started = true);
  close = () => void (this.closed = true);
  treeSnapshot = () => ["a.txt"];
  wantsPause = () => this.heldFor !== null;
  hold = () => this.heldFor;
  onSession = () => void this.sessions++;
  confirmDeletions = () => {
    this.heldFor = null;
  };
  discardDeletions = async () => {
    await this.controls.reset();
    this.heldFor = null;
  };
}

let calls: Array<string>;
let current: MutagenSession;
let safety: FakeSafety;
let safetyStore: ReturnType<typeof memorySafetyStore>;
let manager: SyncManager;
let statuses: Array<FwaiSyncBindingStatus>;
let onSession: ((session: MutagenSession | null) => void) | null;
let dialed: DialInput | null;
let refusals = 0;

const engine: MutagenEngine = {
  version: "0.18.1",
  list: async () => [current],
  create: async () => undefined,
  pause: async (id) => {
    calls.push(`pause ${id}`);
    current = { ...current, paused: true };
  },
  resume: async (id) => {
    calls.push(`resume ${id}`);
    if (refusals > 0) {
      refusals--;
      throw new Error("sync waits while git runs in the cloud environment.");
    }
    current = { ...current, paused: false };
  },
  terminate: async () => undefined,
  flush: async (id) => void calls.push(`flush ${id}`),
  trigger: async (id) => void calls.push(`trigger ${id}`),
  reset: async (id) => void calls.push(`reset ${id}`),
  monitor: (_id, listener) => {
    onSession = listener;
    return () => undefined;
  },
};

const makeManager = () => {
  const bindings: BindingStore = { load: () => [binding], save: () => undefined };
  manager = new SyncManager({
    engine,
    store: bindings,
    requestAgentUrl: async () => "wss://env.example/api/fwai/sync/agent",
    dial: (input) => {
      dialed = input;
      return { probe: () => undefined, close: () => undefined };
    },
    checkLocalFolder: () => true,
    newId: () => "unused0000",
    // oxlint-disable-next-line effecttsgo/global-date -- the manager takes a plain clock.
    now: () => new Date("2026-12-13T00:00:00.000Z"),
    safety: {
      store: safetyStore,
      make: (controls, savedTree) => {
        safety = new FakeSafety(controls, savedTree);
        return safety as unknown as BindingSafety;
      },
    },
  });
  manager.subscribe((status) => statuses.push(status));
  return manager;
};

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  current = session();
  safetyStore = memorySafetyStore();
  statuses = [];
  onSession = null;
  dialed = null;
  refusals = 0;
});
afterEach(() => {
  manager?.stop();
  vi.useRealTimers();
});

describe("SyncManager with the safety layer", () => {
  it("pauses the session for a hold, keeps it paused through the user's resume, and resumes on confirm", async () => {
    await makeManager().start();
    expect(safety.started).toBe(true);
    safety.heldFor = {
      reason: "deletions",
      pending: { deletions: 300, total: 310, sample: ["a"], since: "2026-12-13T00:00:00.000Z" },
    };
    safety.controls.pauseChanged();
    await vi.runOnlyPendingTimersAsync();
    expect(calls).toEqual([`pause ${ID}`]);
    expect(manager.status(ID)).toMatchObject({ state: "paused", hold: { reason: "deletions" } });

    await manager.resume(ID);
    expect(calls).toEqual([`pause ${ID}`]);

    await manager.confirmDeletions(ID);
    expect(calls).toEqual([`pause ${ID}`, `resume ${ID}`]);
    expect(manager.status(ID).hold).toBeNull();
  });

  it("resets the session to discard held deletions", async () => {
    await makeManager().start();
    safety.heldFor = { reason: "git-local", repo: "" };
    await manager.discardDeletions(ID);
    expect(calls).toContain(`reset ${ID}`);
  });

  it("asks for cycles with a non-blocking flush and records safety events", async () => {
    await makeManager().start();
    const seen: Array<unknown> = [];
    manager.subscribeEvents((event) => seen.push(event));
    safety.controls.trigger();
    safety.controls.emitEvent({
      type: "conflict-resolved",
      path: "a.txt",
      savedAs: "a.conflict-mac-1.txt",
      device: "mac",
    });
    await vi.runOnlyPendingTimersAsync();
    expect(calls).toEqual([`trigger ${ID}`]);
    expect(manager.listEvents(ID)).toEqual([
      expect.objectContaining({ type: "conflict-resolved", bindingId: ID, path: "a.txt" }),
    ]);
    expect(seen).toHaveLength(1);
    expect(safetyStore.events).toHaveLength(1);
    // The next flush (before an agent turn) carries it once.
    expect((await manager.flush(ID)).events).toEqual([
      expect.objectContaining({ type: "conflict-resolved", savedAs: "a.conflict-mac-1.txt" }),
    ]);
    expect((await manager.flush(ID)).events).toEqual([]);
  });

  it("passes Mutagen's sessions to the safety layer and words its problems", async () => {
    await makeManager().start();
    onSession!(
      session({
        alpha: {
          connected: true,
          transitionProblems: [{ path: "a.txt", error: "unable to create file: file exists" }],
        },
      }),
    );
    expect(safety.sessions).toBe(1);
    expect(manager.status(ID).problems[0]).toMatchObject({ kind: "case-conflict" });
  });

  it("pauses running sessions at quit with their file lists, and checks them at the next start", async () => {
    await makeManager().start();
    await manager.prepareStop();
    manager.stop();
    expect(calls).toEqual([`pause ${ID}`]);
    expect(safetyStore.quitPaused).toEqual([ID]);
    expect(safetyStore.trees.get(ID)).toEqual(["a.txt"]);

    calls = [];
    await makeManager().start();
    expect(safety.savedTree).toEqual(["a.txt"]);
    expect(calls).toEqual([`resume ${ID}`]);
    expect(safetyStore.quitPaused).toEqual([]);
  });

  it("keeps resuming a session the environment refused to resume", async () => {
    await makeManager().start();
    refusals = 2;
    current = { ...current, paused: true };
    onSession!(current);
    await manager.resume(ID);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.filter((call) => call.startsWith("resume"))).toHaveLength(3);
    expect(current.paused).toBe(false);
  });

  it("shows sync turned away while git runs in the cloud", async () => {
    await makeManager().start();
    const closers: Array<() => void> = [];
    const shim: ShimSession = {
      invocation: { kind: "agent", bindingId: ID, agentVersion: "0.18.1", logLevel: "info" },
      writeStdout: () => true,
      onDrain: () => undefined,
      writeStderr: () => undefined,
      exit: () => undefined,
      onStdin: () => undefined,
      onStdinEnd: () => undefined,
      pauseStdin: () => undefined,
      resumeStdin: () => undefined,
      onClose: (listener) => void closers.push(listener),
    };
    manager.handleShimSession(shim);
    await vi.waitFor(() => expect(dialed).not.toBeNull());
    dialed!.onFailure("sync waits while git runs in the cloud environment.", "git_busy");
    expect(manager.status(ID)).toMatchObject({ state: "paused", hold: { reason: "git-cloud" } });
    dialed!.onOpen?.();
    expect(manager.status(ID).hold).toBeNull();
  });
});
