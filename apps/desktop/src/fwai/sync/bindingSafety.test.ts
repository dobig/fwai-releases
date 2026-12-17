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

const make = (savedTree: ReadonlyArray<string> | null = null) => {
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
        return { gitBusy: () => gitBusy, flushPending: () => undefined, close: () => undefined };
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
    },
  );
  safety.start();
  return safety;
};

const batch = (...paths: Array<string>) => watcher!.onBatch(new Set(paths));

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

  it("settles a conflict once per cycle and asks for the cycle that brings the cloud's version", () => {
    NodeFS.writeFileSync(NodePath.join(root, "both.txt"), "LOCAL");
    const safety = make();
    safety.onSession(conflicted(3));
    safety.onSession(conflicted(3));
    expect(resolved).toHaveLength(1);
    expect(calls).toEqual(["trigger"]);
    expect(events).toEqual([
      { type: "conflict-resolved", path: "both.txt", savedAs: "both.txt.conflict", device: "mac" },
    ]);
    // The rename is ours, not a deletion to judge.
    NodeFS.renameSync(NodePath.join(root, "both.txt"), NodePath.join(root, "both.txt.conflict"));
    batch("both.txt", "both.txt.conflict");
    expect(safety.hold()).toBeNull();
    // Still there after a cycle: try again, at most three times in ten minutes.
    safety.onSession(conflicted(4));
    safety.onSession(conflicted(5));
    safety.onSession(conflicted(6));
    expect(resolved).toHaveLength(3);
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
