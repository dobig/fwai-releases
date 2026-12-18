// oxlint-disable effecttsgo/node-builtin-import -- Builds a real folder for the safety layer to watch.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { FwaiSyncBinding } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { BindingSafety, type SafetyEventInput } from "./bindingSafety.ts";
import type { ResolveInput } from "./conflictResolver.ts";
import type { LocalWatcherOptions } from "./localWatcher.ts";
import type { MutagenSession } from "./sessionStatus.ts";

let root: string;
let watcher: LocalWatcherOptions | null;
let gitBusy: boolean;
let calls: Array<string>;
let events: Array<SafetyEventInput>;
let resolved: Array<ResolveInput>;

const binding = (): FwaiSyncBinding => ({
  id: "bindingone",
  localPath: root,
  environmentId: "env-1" as FwaiSyncBinding["environmentId"],
  remotePath: "/workspace/app",
  ignores: ["node_modules"],
  uploadLimitBytesPerSecond: null,
  paused: false,
  createdAt: "2026-12-13T00:00:00.000Z",
  initialSyncedAt: "2026-12-13T00:00:01.000Z",
});

const files = (count: number, dir = "src") => {
  for (let index = 0; index < count; index++) {
    NodeFS.mkdirSync(NodePath.join(root, dir), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, dir, `f${index}.txt`), "x");
  }
};

const session = (patch: Partial<MutagenSession> = {}): MutagenSession => ({
  identifier: "sync_1",
  status: "watching",
  successfulCycles: 3,
  alpha: { connected: true },
  beta: { connected: true },
  ...patch,
});

const make = (
  savedTree: ReadonlyArray<string> | null = null,
  settle?: ConstructorParameters<typeof BindingSafety>[1]["settle"],
) => {
  const safety = new BindingSafety(
    {
      binding,
      pauseChanged: () => void calls.push(`pause:${String(safety.wantsPause())}`),
      trigger: () => void calls.push("trigger"),
      reset: async () => void calls.push("reset"),
      emitEvent: (event) => void events.push(event),
      statusChanged: () => undefined,
      log: () => undefined,
    },
    {
      watch: (options) => {
        watcher = options;
        return {
          gitBusy: () => gitBusy,
          flushPending: () => undefined,
          recheckGit: () => gitBusy,
          close: () => undefined,
        };
      },
      resolve: (input) => {
        resolved.push(input);
        return input.conflicts.map((conflict) => ({
          type: "conflict-resolved" as const,
          root: conflict.root,
          path: conflict.root,
          savedAs: `${conflict.root}.conflict`,
          device: input.device,
        }));
      },
      device: "mac",
      savedTree,
      ...(settle === undefined ? {} : { settle }),
    },
  );
  safety.start();
  return safety;
};

/** The fake clock now: a batch delivered at once began when it is delivered. */
const clockNow = () => vi.getMockedSystemTime()!.getTime();
const batch = (...paths: Array<string>) => watcher!.onBatch(new Set(paths), clockNow());

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-safety-"));
  watcher = null;
  gitBusy = false;
  calls = [];
  events = [];
  resolved = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("BindingSafety deletions", () => {
  it("lets a small batch through as a cycle", () => {
    files(100);
    make();
    NodeFS.rmSync(NodePath.join(root, "src", "f1.txt"));
    batch("src/f1.txt");
    expect(calls).toEqual(["trigger"]);
  });

  it("holds a mass deletion before Mutagen sees it, then lets it through on confirm", () => {
    files(100);
    NodeFS.writeFileSync(NodePath.join(root, "README.md"), "x");
    const safety = make();
    NodeFS.rmSync(NodePath.join(root, "src"), { recursive: true });
    batch("src");
    expect(calls).toEqual(["pause:true"]);
    expect(safety.hold()).toMatchObject({
      reason: "deletions",
      pending: { deletions: 100, total: 101 },
    });
    expect(events[0]).toMatchObject({ type: "deletions-held" });

    safety.confirmDeletions();
    expect(safety.hold()).toBeNull();
    expect(calls).toEqual(["pause:true", "pause:false", "trigger"]);
    expect(events.at(-1)).toEqual({ type: "deletions-confirmed", deletions: 100 });
    // The rest of the same `rm`, arriving just after the confirm, goes through too.
    NodeFS.rmSync(NodePath.join(root, "README.md"));
    batch("README.md");
    expect(safety.hold()).toBeNull();
  });

  it("brings a held batch back by resetting the session's history", async () => {
    files(50);
    const safety = make();
    NodeFS.rmSync(NodePath.join(root, "src"), { recursive: true });
    batch("src");
    await safety.discardDeletions();
    expect(calls).toEqual(["pause:true", "reset", "pause:false", "trigger"]);
    expect(events.at(-1)).toEqual({ type: "deletions-discarded", deletions: 50 });
  });

  it("does not count deletions Mutagen made while writing the cloud's changes here", () => {
    files(100);
    const safety = make();
    safety.onSession(session({ status: "transitioning" }));
    NodeFS.rmSync(NodePath.join(root, "src"), { recursive: true });
    batch("src");
    expect(safety.hold()).toBeNull();
    safety.onSession(session({ status: "watching" }));
    // A user deletion shortly after Mutagen finished writing still counts.
    vi.advanceTimersByTime(500);
    files(100, "lib");
    batch("lib");
    NodeFS.rmSync(NodePath.join(root, "lib"), { recursive: true });
    batch("lib");
    expect(safety.hold()).toMatchObject({ reason: "deletions" });
  });

  it("does not count the cloud's deletions when the monitor skips straight from reconciling to watching", () => {
    files(100);
    const safety = make();
    safety.onSession(session());
    safety.onSession(session({ status: "reconciling" }));
    NodeFS.rmSync(NodePath.join(root, "src"), { recursive: true });
    safety.onSession(session({ status: "watching", successfulCycles: 4 }));
    vi.advanceTimersByTime(150);
    batch("src");
    expect(safety.hold()).toBeNull();
  });

  it("does not count the cloud's deletions when the monitor only shows the cycle count move", () => {
    files(100);
    const safety = make();
    safety.onSession(session());
    NodeFS.rmSync(NodePath.join(root, "src"), { recursive: true });
    safety.onSession(session({ successfulCycles: 4 }));
    vi.advanceTimersByTime(150);
    batch("src");
    expect(safety.hold()).toBeNull();
  });

  it("still counts the user's deletions while the cycle carrying earlier ones up runs", () => {
    files(400);
    const safety = make();
    safety.onSession(session());
    NodeFS.rmSync(NodePath.join(root, "src", "f0.txt"));
    batch("src/f0.txt");
    expect(calls).toEqual(["trigger"]);
    safety.onSession(session({ status: "reconciling" }));
    for (let file = 1; file < 400; file++)
      NodeFS.rmSync(NodePath.join(root, "src", `f${file}.txt`));
    batch("src");
    expect(safety.hold()).toMatchObject({ reason: "deletions" });
  });

  it("adds up a slow deletion across batches", () => {
    files(400);
    const safety = make();
    for (let index = 0; index < 400; index += 50) {
      for (let file = index; file < index + 50; file++) {
        NodeFS.rmSync(NodePath.join(root, "src", `f${file}.txt`));
      }
      batch(...Array.from({ length: 50 }, (_, file) => `src/f${index + file}.txt`));
      vi.advanceTimersByTime(1_000);
    }
    expect(safety.hold()).toMatchObject({ reason: "deletions" });
  });

  it("judges deletions made while the app was closed against the list saved at quit", () => {
    files(10);
    const saved = [
      ...Array.from({ length: 10 }, (_, index) => `src/f${index}.txt`),
      ...Array.from({ length: 90 }, (_, index) => `gone/g${index}.txt`),
    ];
    const safety = make(saved);
    expect(safety.hold()).toMatchObject({ reason: "deletions", pending: { deletions: 90 } });
    expect(safety.wantsPause()).toBe(true);
  });
});

describe("BindingSafety and the watcher's quiet wait", () => {
  it("judges a batch by when it began: the cloud's deletions delivered after the grace are not the user's", () => {
    files(100);
    const safety = make();
    safety.onSession(session({ status: "transitioning" }));
    const began = clockNow();
    NodeFS.rmSync(NodePath.join(root, "src"), { recursive: true });
    safety.onSession(session({ status: "watching", successfulCycles: 4 }));
    // The watcher waits for quiet (and FSEvents lags) past the 300 ms grace before delivering.
    vi.advanceTimersByTime(1_500);
    watcher!.onBatch(new Set(["src"]), began);
    expect(safety.hold()).toBeNull();
  });
});

describe("BindingSafety around a run_on_local command", () => {
  it("starts no cycles of its own and settles nothing until the command's window closes", async () => {
    files(3);
    const safety = make();
    safety.beginHandoff();
    NodeFS.writeFileSync(NodePath.join(root, "src", "f0.txt"), "y");
    batch("src/f0.txt");
    safety.onSession(
      session({
        successfulCycles: 4,
        conflicts: [
          {
            root: "both.txt",
            alphaChanges: [{ path: "both.txt", new: { kind: "file" } }],
            betaChanges: [{ path: "both.txt", new: { kind: "file" } }],
          },
        ],
      }),
    );
    await Promise.resolve();
    expect(calls).toEqual([]);
    expect(resolved).toHaveLength(0);
    safety.endHandoff();
    await safety.settleNow();
    expect(calls[0]).toBe("trigger");
    expect(resolved).toHaveLength(1);
  });

  it("after the command, a clash its barrier left settles as the command's; a clean cycle closes the window", async () => {
    const settled: Array<boolean> = [];
    const safety = make(null, async (conflicts, handoff) => {
      settled.push(handoff);
      return {
        settled: conflicts.map((conflict) => ({ root: conflict.root, silent: false })),
        unsupported: [],
        events: [],
        removedLocally: [],
      };
    });
    safety.beginHandoff();
    safety.onSession(session({ successfulCycles: 4 }));
    // The command exited and its after-barrier could not settle: the link dropped.
    safety.armHandoffTimeout();
    const clash = {
      root: "gen.ts",
      alphaChanges: [{ path: "gen.ts", new: { kind: "file" } }],
      betaChanges: [{ path: "gen.ts", new: { kind: "file" } }],
    };
    // Back on the link, Mutagen reports the clash again.
    safety.onSession(session({ successfulCycles: 5, conflicts: [clash] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual([true]);
    expect(safety.inHandoff()).toBe(true);
    safety.onSession(session({ successfulCycles: 6 }));
    expect(safety.inHandoff()).toBe(false);
  });

  it("a clean cycle while the command still runs keeps the window", () => {
    const safety = make();
    safety.beginHandoff();
    safety.onSession(session({ successfulCycles: 4 }));
    safety.onSession(session({ successfulCycles: 5 }));
    expect(safety.inHandoff()).toBe(true);
  });

  it("keeps the window open for as long as the longest command may run", () => {
    const safety = make();
    safety.beginHandoff();
    vi.advanceTimersByTime(15 * 60_000);
    expect(safety.inHandoff()).toBe(true);
    vi.advanceTimersByTime(16 * 60_000);
    expect(safety.inHandoff()).toBe(false);
  });

  it("closes a window whose after-barrier never came", () => {
    const safety = make();
    safety.beginHandoff();
    safety.armHandoffTimeout();
    expect(safety.inHandoff()).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(safety.inHandoff()).toBe(false);
  });

  it("re-reads git's locks when the command exits, with no settle wait", () => {
    files(3);
    const safety = make();
    gitBusy = true;
    watcher!.onGitBusy(true);
    vi.advanceTimersByTime(2_000);
    expect(safety.hold()).toEqual({ reason: "git-local", repo: "" });
    // git exited: its lock is gone, though the watcher's own settle wait has not run out.
    gitBusy = false;
    expect(safety.rescanNow()).toBeNull();
  });
});

describe("BindingSafety git", () => {
  it("defers cycles during a local git command and pauses when it runs long", () => {
    files(3);
    const safety = make();
    gitBusy = true;
    watcher!.onGitBusy(true);
    NodeFS.writeFileSync(NodePath.join(root, "src", "f0.txt"), "y");
    batch("src/f0.txt");
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(2_000);
    expect(safety.hold()).toEqual({ reason: "git-local", repo: "" });
    expect(calls).toEqual(["pause:true"]);
    gitBusy = false;
    watcher!.onGitBusy(false);
    expect(calls).toEqual(["pause:true", "pause:false", "trigger"]);
  });

  it("runs a deferred cycle when a short git command ends", () => {
    files(3);
    make();
    gitBusy = true;
    watcher!.onGitBusy(true);
    batch("src/f0.txt");
    gitBusy = false;
    watcher!.onGitBusy(false);
    vi.advanceTimersByTime(5_000);
    expect(calls).toEqual(["trigger"]);
  });
});

describe("BindingSafety conflicts and problems", () => {
  const conflicted = (cycles: number) =>
    session({
      successfulCycles: cycles,
      conflicts: [
        {
          root: "both.txt",
          alphaChanges: [{ path: "both.txt", new: { kind: "file" } }],
          betaChanges: [{ path: "both.txt", new: { kind: "file" } }],
        },
      ],
    });

  it("settles a conflict once per cycle and asks for the cycle that brings the cloud's version", async () => {
    NodeFS.writeFileSync(NodePath.join(root, "both.txt"), "LOCAL");
    const safety = make();
    safety.onSession(conflicted(3));
    safety.onSession(conflicted(3));
    await safety.settleNow();
    expect(resolved).toHaveLength(1);
    expect(calls).toEqual(["trigger"]);
    expect(events).toEqual([
      {
        type: "conflict-resolved",
        path: "both.txt",
        savedAs: "both.txt.conflict",
        device: "mac",
        winner: "cloud",
      },
    ]);
    // The rename is ours, not a deletion to judge.
    NodeFS.renameSync(NodePath.join(root, "both.txt"), NodePath.join(root, "both.txt.conflict"));
    batch("both.txt", "both.txt.conflict");
    expect(safety.hold()).toBeNull();
    // Still there after a cycle: try again, at most three times in ten minutes.
    for (const cycle of [4, 5, 6]) {
      safety.onSession(conflicted(cycle));
      await safety.settleNow();
    }
    expect(resolved).toHaveLength(3);
  });

  it("leaves conflicts for the next cycle when settling fails, instead of the cloud winning", async () => {
    const safety = make(null, async () => Promise.reject(new Error("the link dropped")));
    safety.onSession(conflicted(3));
    await safety.settleNow();
    expect(resolved).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it("settles the old way what the environment cannot settle in place", async () => {
    const safety = make(null, async (conflicts) => ({
      settled: [],
      unsupported: conflicts,
      events: [],
      removedLocally: [],
    }));
    safety.onSession(conflicted(3));
    await safety.settleNow();
    expect(resolved).toHaveLength(1);
  });

  it("leaves conflicts alone while disconnected or held", () => {
    const safety = make();
    safety.onSession({ ...conflicted(3), beta: { connected: false } });
    safety.onSession({ ...conflicted(3), paused: true });
    expect(resolved).toHaveLength(0);
  });

  it("reports each new problem once in plain words", () => {
    const safety = make();
    const withProblem = session({
      beta: {
        connected: true,
        scanProblems: [{ path: "link", error: "invalid symbolic link: target is absolute" }],
      },
    });
    safety.onSession(withProblem);
    safety.onSession(withProblem);
    expect(events).toEqual([
      expect.objectContaining({ type: "problem", kind: "absolute-symlink", path: "link" }),
    ]);
  });
});
