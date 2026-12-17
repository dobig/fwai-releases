import type { EnvironmentId } from "../baseSchemas.ts";
import type { FwaiSyncBindingStatus, FwaiSyncBindingView, FwaiSyncEvent } from "./sync.ts";
import { describe, expect, it } from "vite-plus/test";

import { fwaiNotificationItems } from "./notifications.ts";

const AT = "2026-12-15T10:00:00.000Z";

const view = (status: Partial<FwaiSyncBindingStatus> = {}): FwaiSyncBindingView => ({
  binding: {
    id: "binding01",
    localPath: "/Users/me/fwai-sync-test",
    environmentId: "env-1" as EnvironmentId,
    remotePath: "/workspace/app",
    ignores: [],
    uploadLimitBytesPerSecond: null,
    paused: false,
    createdAt: AT,
    initialSyncedAt: AT,
  },
  status: {
    bindingId: "binding01",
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
    ...status,
  },
});

const held = view({
  hold: { reason: "deletions", pending: { deletions: 40, total: 60, sample: [], since: AT } },
});

const conflict: FwaiSyncEvent = {
  id: "event-1",
  bindingId: "binding01",
  at: "2026-12-15T09:00:00.000Z",
  type: "conflict-resolved",
  path: "notes.md",
  savedAs: "notes (conflict).md",
  device: "laptop",
};

describe("fwaiNotificationItems", () => {
  it("shows a held batch as an action item until the hold clears", () => {
    const items = fwaiNotificationItems({ sync: { views: [held], events: [] } });
    expect(items).toMatchObject([
      {
        kind: "action",
        subject: { type: "sync-deletions-held", folder: "fwai-sync-test", deletions: 40 },
      },
    ]);
    expect(fwaiNotificationItems({ sync: { views: [view()], events: [] } })).toEqual([]);
  });

  it("leaves out holds that end on their own", () => {
    const gitHold = view({ hold: { reason: "git-cloud" } });
    expect(fwaiNotificationItems({ sync: { views: [gitHold], events: [] } })).toEqual([]);
  });

  it("drops events of a removed binding", () => {
    expect(fwaiNotificationItems({ sync: { views: [], events: [conflict] } })).toEqual([]);
  });
});
