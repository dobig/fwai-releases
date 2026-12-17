import { assert, describe, it } from "@effect/vitest";
import type {
  EnvironmentId,
  FwaiLocalSyncUpdate,
  FwaiSyncBindingStatus,
  FwaiSyncBindingView,
  FwaiSyncHold,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { heldBindingChanges } from "./holdNotice.ts";

const AT = "2026-12-15T10:00:00.000Z";

const status = (bindingId: string, hold: FwaiSyncHold | null): FwaiSyncBindingStatus => ({
  bindingId,
  state: "synced",
  engineStatus: null,
  localConnected: true,
  cloudConnected: true,
  pendingFiles: 0,
  initialUpload: null,
  conflicts: [],
  problems: [],
  lastError: null,
  successfulCycles: 1,
  updatedAt: AT,
  hold,
});

const view = (bindingId: string, localPath: string): FwaiSyncBindingView => ({
  binding: {
    id: bindingId,
    localPath,
    environmentId: "env-1" as EnvironmentId,
    remotePath: "/workspace/app",
    ignores: [],
    uploadLimitBytesPerSecond: null,
    paused: false,
    createdAt: AT,
    initialSyncedAt: AT,
  },
  status: status(bindingId, null),
});

const deletions = (count: number, since = AT): FwaiSyncHold => ({
  reason: "deletions",
  pending: { deletions: count, total: 100, sample: [], since },
});

const snapshot = (bindings: ReadonlyArray<FwaiSyncBindingView>): FwaiLocalSyncUpdate => ({
  type: "snapshot",
  snapshot: { availability: { available: true }, bindings, accountEnvironmentId: null },
});

const run = (updates: ReadonlyArray<FwaiLocalSyncUpdate>) =>
  heldBindingChanges(Stream.fromIterable(updates)).pipe(Stream.runCollect);

describe("heldBindingChanges", () => {
  it.effect("reports a deletion hold once, and again only when it changes or ends", () =>
    Effect.gen(function* () {
      const reports = yield* run([
        snapshot([view("binding01", "/Users/me/fwai-sync-test/")]),
        { type: "status", status: status("binding01", deletions(40)) },
        // Status ticks while the hold stands do not report it again.
        { type: "status", status: status("binding01", deletions(40)) },
        { type: "status", status: status("binding01", deletions(40)) },
        { type: "status", status: status("binding01", null) },
        { type: "status", status: status("binding01", deletions(25, "2026-12-15T11:00:00.000Z")) },
      ]);
      assert.deepStrictEqual(
        [...reports].map((holds) => holds.map((hold) => `${hold.name}:${hold.deletions}`)),
        [[], ["fwai-sync-test:40"], [], ["fwai-sync-test:25"]],
      );
    }),
  );

  it.effect("leaves out holds that end on their own", () =>
    Effect.gen(function* () {
      const reports = yield* run([
        snapshot([view("binding01", "C:\\work\\app")]),
        { type: "status", status: status("binding01", { reason: "git-local", repo: "" }) },
        { type: "status", status: status("binding01", { reason: "git-cloud" }) },
      ]);
      assert.deepStrictEqual([...reports], [[]]);
    }),
  );

  it.effect("a snapshot replaces what was held, so a removed binding drops out", () =>
    Effect.gen(function* () {
      const held = {
        ...view("binding01", "C:\\work\\app"),
        status: status("binding01", deletions(30)),
      };
      const reports = yield* run([snapshot([held]), snapshot([])]);
      assert.deepStrictEqual(
        [...reports].map((holds) => holds.map((hold) => hold.name)),
        [["app"], []],
      );
    }),
  );
});
