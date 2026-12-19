// oxlint-disable effecttsgo/node-builtin-import -- Builds a real folder for the safety layer to watch.
// The barrier after a local command re-reads the folder itself (#410, #415).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { FwaiSyncBinding } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { BindingSafety, type SafetyEventInput } from "./bindingSafety.ts";
import type { ResolveInput } from "./conflictResolver.ts";
import type { MutagenSession } from "./sessionStatus.ts";

let root: string;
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
      watch: () => ({
        gitBusy: () => gitBusy,
        flushPending: () => undefined,
        recheckGit: () => gitBusy,
        close: () => undefined,
      }),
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

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-safety-"));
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

describe("BindingSafety.rescanNow", () => {
  it("judges deletions made while Mutagen writes here, without waiting for the watcher", () => {
    files(100);
    const safety = make();
    // Mutagen is writing the cloud's changes: watcher batches now count as its own.
    safety.onSession(session({ status: "transitioning" }));
    for (let index = 0; index < 50; index++) {
      NodeFS.rmSync(NodePath.join(root, "src", `f${index}.txt`));
    }
    const hold = safety.rescanNow();
    expect(hold?.reason).toBe("deletions");
    expect(hold?.reason === "deletions" ? hold.pending.deletions : null).toBe(50);
    expect(calls).toEqual(["pause:true"]);
    expect(events.map((event) => event.type)).toEqual(["deletions-held"]);
  });

  it("asks for a cycle and holds nothing for an ordinary change", () => {
    files(100);
    const safety = make();
    NodeFS.rmSync(NodePath.join(root, "src", "f1.txt"));
    NodeFS.writeFileSync(NodePath.join(root, "src", "new.txt"), "x");
    expect(safety.rescanNow()).toBeNull();
    expect(calls).toEqual(["trigger"]);
  });
});

describe("BindingSafety.rescanBaseline", () => {
  it("takes the cloud's deletions as the new picture, so only the command's are judged after", () => {
    files(100);
    const safety = make();
    // The flush before the command brought the cloud's deletion of 60 files here.
    for (let index = 0; index < 60; index++) {
      NodeFS.rmSync(NodePath.join(root, "src", `f${index}.txt`));
    }
    expect(safety.rescanBaseline()).toBeNull();
    expect(calls).toEqual([]);
    expect(events).toEqual([]);
    // The command deletes one file: an ordinary change, not a mass deletion.
    NodeFS.rmSync(NodePath.join(root, "src", "f60.txt"));
    expect(safety.rescanNow()).toBeNull();
    expect(calls).toEqual(["trigger"]);
  });

  it("keeps a hold already on the binding", () => {
    files(100);
    const safety = make();
    for (let index = 0; index < 60; index++) {
      NodeFS.rmSync(NodePath.join(root, "src", `f${index}.txt`));
    }
    safety.rescanNow();
    expect(safety.rescanBaseline()?.reason).toBe("deletions");
  });
});
