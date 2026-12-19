import type { FwaiSyncBinding, FwaiSyncBindingStatus, FwaiSyncHold } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { FWAI_SYNC_IGNORES_VERSION } from "../sync/settle/fileClasses.ts";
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
  labels: { "fwai-binding": ID, "fwai-ignores": FWAI_SYNC_IGNORES_VERSION },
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
  /** What the manager asked of the safety layer, in order. */
  asked: Array<string> = [];
  flushPending = () => void this.asked.push("drain");
  recheckGit = () => void this.asked.push("recheck git");
  /** Settling never finishes (a slow cloud), for the deadline. */
  settleHangs = false;
  /** Settling fails this many more times (the cloud's link dropped); conflicts stay. */
  settleFailures = 0;
  givenUp = false;
  handoff = false;
  inHandoff = () => this.handoff;
  settles = () => !this.givenUp;
  settleNow = async (handoff = false) => {
    this.asked.push(`settle${handoff ? " as handoff" : ""}`);
    if (this.settleHangs) return new Promise<void>(() => undefined);
    if (this.settleFailures > 0) {
      this.settleFailures--;
      return;
    }
    current = { ...current, conflicts: [] };
  };
  rescanBaseline = () => this.heldFor;
  rescanNow = () => this.heldFor;
  beginHandoff = () => void this.asked.push("begin handoff");
  armHandoffTimeout = () => void this.asked.push("arm handoff timeout");
  endHandoff = () => void this.asked.push("end handoff");
}

const fakeShim = () => {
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
    onClose: () => undefined,
  };
  return { shim };
};

let calls: Array<string>;
let current: MutagenSession;
let safety: FakeSafety;
let safetyStore: ReturnType<typeof memorySafetyStore>;
let manager: SyncManager;
let statuses: Array<FwaiSyncBindingStatus>;
let onSession: ((session: MutagenSession | null) => void) | null;
let dialed: DialInput | null;
let refusals = 0;
let created: Array<string>;
let restored: Array<string>;

const engine: MutagenEngine = {
  version: "0.18.1",
  list: async () => [current],
  create: async (input) => {
    created.push(input.id);
    current = session();
  },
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
  terminate: async (id) => void calls.push(`terminate ${id}`),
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
    restoreCopy: async (_binding, copy) => void restored.push(`${copy.side}:${copy.id}`),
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
  created = [];
  restored = [];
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

  describe("one directory", () => {
    it("a flush drains the watcher and looks at git's locks before it cycles", async () => {
      await makeManager().start();
      await manager.flush(ID);
      expect(safety.asked.slice(0, 2)).toEqual(["drain", "recheck git"]);
      expect(calls).toContain(`flush ${ID}`);
    });

    it("the command window opens at the barrier before it and closes after its handoff flush", async () => {
      await makeManager().start();
      manager.rescanLocal(ID, "baseline");
      manager.rescanLocal(ID, "judge");
      current = session({
        conflicts: [
          { root: "gen.ts", alphaChanges: [{ path: "gen.ts" }], betaChanges: [{ path: "gen.ts" }] },
        ],
      });
      const result = await manager.flush(ID, { timeoutMs: 30_000, handoff: true });
      expect(result.flushed).toBe(true);
      expect(safety.asked).toEqual([
        "begin handoff",
        "arm handoff timeout",
        "drain",
        "recheck git",
        "settle as handoff",
        "end handoff",
      ]);
      // A second cycle confirmed the settlement.
      expect(calls.filter((call) => call === `flush ${ID}`)).toHaveLength(2);
    });

    it("a held folder before the command opens no window", async () => {
      await makeManager().start();
      safety.heldFor = { reason: "git-local", repo: "" };
      expect(manager.rescanLocal(ID, "baseline")).toEqual({ reason: "git-local", repo: "" });
      expect(safety.asked).not.toContain("begin handoff");
    });

    it("waits through a git hold that ends within the deadline", async () => {
      await makeManager().start();
      safety.heldFor = { reason: "git-local", repo: "" };
      const flushing = manager.flush(ID, { timeoutMs: 30_000 });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(calls).not.toContain(`flush ${ID}`);
      safety.heldFor = null;
      safety.controls.statusChanged();
      await vi.advanceTimersByTimeAsync(0);
      expect((await flushing).flushed).toBe(true);
    });

    it("a git_busy refusal that lands after the next connection opened does not stick", async () => {
      await makeManager().start();
      onSession!(current);
      manager.handleShimSession(fakeShim().shim);
      await vi.advanceTimersByTimeAsync(0);
      // The old connection's refusal arrives late; Mutagen is connected again meanwhile.
      dialed!.onFailure("git is running", "git_busy");
      expect(manager.status(ID).hold).toEqual({ reason: "git-cloud" });
      onSession!(current);
      expect(manager.status(ID).hold).toBeNull();
      expect((await manager.flush(ID)).flushed).toBe(true);
    });

    it("recreates a session made with older built-in ignores, only after a clean flush", async () => {
      current = { ...session(), labels: { "fwai-binding": ID } };
      await makeManager().start();
      expect(created).toEqual([]);
      onSession!(current);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toContain(`terminate ${ID}`);
      expect(created).toEqual([ID]);
      expect(calls.indexOf(`flush ${ID}`)).toBeLessThan(calls.indexOf(`terminate ${ID}`));
    });

    it("leaves an older session alone while conflicts are open", async () => {
      current = {
        ...session(),
        labels: { "fwai-binding": ID },
        conflicts: [{ root: "a", alphaChanges: [], betaChanges: [] }],
      };
      await makeManager().start();
      onSession!(current);
      await vi.advanceTimersByTimeAsync(0);
      expect(created).toEqual([]);
    });

    it("restores a kept copy and marks its event", async () => {
      await makeManager().start();
      const seen: Array<unknown> = [];
      manager.subscribeEvents((event) => seen.push(event));
      safety.controls.emitEvent({
        type: "conflict-resolved",
        path: "notes.md",
        savedAs: null,
        device: "mac",
        winner: "cloud",
        copy: { side: "local", id: "20261213T000000Z-0a0b0c0d" },
      });
      const [event] = manager.listEvents(ID);
      await manager.restoreConflictCopy(ID, event!.id);
      expect(restored).toEqual(["local:20261213T000000Z-0a0b0c0d"]);
      expect(manager.listEvents(ID)[0]).toMatchObject({
        id: event!.id,
        restoredAt: "2026-12-13T00:00:00.000Z",
      });
      expect(seen).toHaveLength(2);
      await expect(manager.restoreConflictCopy(ID, "nope")).rejects.toThrow(/no copy/);
    });

    it("a settlement that does not finish in time is not a flushed barrier", async () => {
      await makeManager().start();
      safety.settleHangs = true;
      current = session({
        conflicts: [{ root: "a", alphaChanges: [{ path: "a" }], betaChanges: [{ path: "a" }] }],
      });
      const flushing = manager.flush(ID, { timeoutMs: 5_000, handoff: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await flushing).flushed).toBe(false);
    });

    const genConflict = () =>
      session({
        conflicts: [
          { root: "gen.ts", alphaChanges: [{ path: "gen.ts" }], betaChanges: [{ path: "gen.ts" }] },
        ],
      });

    it("a link blip during the handoff flush is waited through, not answered as flushed", async () => {
      await makeManager().start();
      manager.rescanLocal(ID, "baseline");
      manager.rescanLocal(ID, "judge");
      current = genConflict();
      safety.settleFailures = 3;
      const flushing = manager.flush(ID, { timeoutMs: 30_000, handoff: true });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await flushing;
      expect(result.flushed).toBe(true);
      expect(result.status.conflicts).toEqual([]);
      expect(safety.asked.filter((entry) => entry === "settle as handoff")).toHaveLength(4);
      expect(safety.asked.at(-1)).toBe("end handoff");
    });

    it("a handoff flush that leaves conflicts open keeps the window instead of closing it", async () => {
      await makeManager().start();
      manager.rescanLocal(ID, "baseline");
      manager.rescanLocal(ID, "judge");
      current = genConflict();
      safety.settleFailures = Number.POSITIVE_INFINITY;
      const flushing = manager.flush(ID, { timeoutMs: 5_000, handoff: true });
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await flushing;
      expect(result.flushed).toBe(false);
      expect(result.status.conflicts.map((conflict) => conflict.root)).toEqual(["gen.ts"]);
      expect(safety.asked).not.toContain("end handoff");
      expect(safety.asked.at(-1)).toBe("arm handoff timeout");
    });

    it("another flush during a command's window settles as the window's", async () => {
      await makeManager().start();
      safety.handoff = true;
      current = genConflict();
      expect((await manager.flush(ID)).flushed).toBe(true);
      expect(safety.asked).toContain("settle as handoff");
      expect(safety.asked).not.toContain("settle");
    });

    it("conflicts the settler gave up on are reported at once, not waited for", async () => {
      await makeManager().start();
      safety.givenUp = true;
      current = genConflict();
      const result = await manager.flush(ID, { timeoutMs: 30_000 });
      expect(result.flushed).toBe(true);
      expect(result.status.conflicts).toHaveLength(1);
      expect(safety.asked).not.toContain("settle");
    });

    it("never recreates a session while a command runs, and a barrier waits for a recreation", async () => {
      current = { ...session(), labels: { "fwai-binding": ID } };
      await makeManager().start();
      safety.handoff = true;
      await manager.flush(ID);
      expect(calls).not.toContain(`terminate ${ID}`);
      safety.handoff = false;
      await manager.flush(ID);
      // Already done when the flush answered, not after.
      expect(calls).toContain(`terminate ${ID}`);
      expect(created).toEqual([ID]);
    });
  });
});
