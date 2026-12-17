// oxlint-disable effecttsgo/node-builtin-import -- Builds real folders to snapshot.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import type { FwaiSyncBarrierBinding } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiSyncSnapshots from "./FwaiSyncSnapshots.ts";
import { renderSyncContext } from "./FwaiSyncTurnContext.ts";

const folders = () => {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-snaps-"));
  const app = NodePath.join(base, "workspace", "app");
  NodeFS.mkdirSync(app, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(app, "a.txt"), "a");
  return { base, app, workspace: NodePath.join(base, "workspace") };
};

describe("FwaiSyncSnapshots", () => {
  it.effect("snapshots the turn's synced folders, at most every 30 s, and skips others", () =>
    Effect.gen(function* () {
      const { base, app, workspace } = folders();
      try {
        const snapshots = yield* FwaiSyncSnapshots.make({
          workspaceRoot: workspace,
          storeDir: NodePath.join(base, "data", "fwai-snapshots"),
          intervalMinutes: 0,
          keepDays: 7,
          maxBytes: 1_000_000,
          syncedRoots: Effect.succeed([app]),
        });
        yield* snapshots.beforeTurn([app, "/etc"]);
        assert.lengthOf(yield* snapshots.list(app), 1);
        NodeFS.writeFileSync(NodePath.join(app, "b.txt"), "b");
        yield* snapshots.beforeTurn([app]);
        assert.lengthOf(yield* snapshots.list(app), 1);
        yield* TestClock.adjust("31 seconds");
        yield* snapshots.beforeTurn([app]);
        const listed = yield* snapshots.list(app);
        assert.lengthOf(listed, 2);
        assert.isTrue(listed.every((snapshot) => snapshot.reason === "turn"));
      } finally {
        NodeFS.rmSync(base, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("is off without a workspace root", () =>
    Effect.gen(function* () {
      const snapshots = yield* FwaiSyncSnapshots.make({
        workspaceRoot: null,
        storeDir: "/nonexistent/fwai-snapshots",
        intervalMinutes: 30,
        keepDays: 7,
        maxBytes: 1,
        syncedRoots: Effect.succeed([]),
      });
      assert.isFalse(snapshots.enabled);
      yield* snapshots.beforeTurn(["/workspace/app"]);
      const error = yield* Effect.flip(snapshots.list());
      assert.strictEqual(error.code, "unavailable");
    }).pipe(Effect.scoped),
  );
});

describe("renderSyncContext with safety events", () => {
  it("tells the agent where the user's version went, whose commits won and what is held", () => {
    const binding: FwaiSyncBarrierBinding = {
      bindingId: "bindingone",
      remotePath: "/workspace/app",
      outcome: "flushed",
      conflicts: [],
      problems: [],
      lastSeenAt: "2026-12-13T10:00:00.000Z",
      error: null,
      events: [
        {
          type: "conflict-resolved",
          id: "e1",
          bindingId: "bindingone",
          at: "2026-12-13T10:00:00.000Z",
          path: "notes.md",
          savedAs: "notes.conflict-mac-20261213-100000.md",
          device: "mac",
        },
        {
          type: "git-diverged",
          id: "e2",
          bindingId: "bindingone",
          at: "2026-12-13T10:00:00.000Z",
          repo: "",
          savedBranches: [{ branch: "fwai-conflict/main-mac-1", commit: "a".repeat(40) }],
          paths: [".git/refs/heads/main"],
        },
        {
          type: "deletions-held",
          id: "e3",
          bindingId: "bindingone",
          at: "2026-12-13T10:00:00.000Z",
          pending: { deletions: 300, total: 310, sample: [], since: "2026-12-13T10:00:00.000Z" },
        },
      ],
    };
    const text = renderSyncContext({
      bindings: [binding],
      changed: new Map(),
      now: DateTime.makeUnsafe("2026-12-13T10:00:01.000Z"),
    });
    assert.include(text, "notes.md (user's version: notes.conflict-mac-20261213-100000.md)");
    assert.include(text, "the user's local commits are on fwai-conflict/main-mac-1");
    assert.include(text, "holding those deletions");
  });
});
