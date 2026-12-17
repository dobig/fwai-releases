import type {
  EnvironmentId,
  FwaiSyncBindingStatus,
  FwaiSyncBindingSummary,
  FwaiSyncBindingView,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  bindingMatchesProject,
  defaultRemotePath,
  mostUrgentBadge,
  summaryBadgeOf,
  syncBadgeOf,
} from "./syncStatus.logic";

const CLOUD = "env-cloud" as EnvironmentId;
const LOCAL = "env-local" as EnvironmentId;

const view = (status: Partial<FwaiSyncBindingStatus>, paused = false): FwaiSyncBindingView => ({
  binding: {
    id: "binding0001",
    localPath: "/Users/me/app",
    environmentId: CLOUD,
    remoteProjectId: "project-cloud",
    remotePath: "/workspace/app",
    ignores: [],
    uploadLimitBytesPerSecond: null,
    paused,
    createdAt: "2026-12-13T00:00:00.000Z",
    initialSyncedAt: null,
  },
  status: {
    bindingId: "binding0001",
    state: "synced",
    engineStatus: "watching",
    localConnected: true,
    cloudConnected: true,
    pendingFiles: 0,
    initialUpload: null,
    conflicts: [],
    problems: [],
    lastError: null,
    successfulCycles: 1,
    updatedAt: "2026-12-13T00:00:00.000Z",
    ...status,
  },
});

const pendingDeletions = {
  reason: "deletions" as const,
  pending: { deletions: 40, total: 100, sample: [], since: "2026-12-13T00:00:00.000Z" },
};

describe("syncBadgeOf", () => {
  it.each([
    ["an error over everything", { state: "error", hold: pendingDeletions }, "error"],
    [
      "held deletions over conflicts",
      {
        state: "paused",
        hold: pendingDeletions,
        conflicts: [{ root: "a", localChanges: [], cloudChanges: [] }],
      },
      "deletions",
    ],
    ["a git hold over a pause", { state: "paused", hold: { reason: "git-cloud" } }, "git"],
    ["a dropped side", { state: "reconnecting" }, "reconnecting"],
    ["files in flight", { state: "syncing", pendingFiles: 3 }, "pending"],
    ["a cycle with nothing counted", { state: "syncing", pendingFiles: null }, "syncing"],
    ["no desktop sync at all", { state: "unavailable" }, "unavailable"],
  ] as const)("reads %s", (_name, status, kind) => {
    expect(syncBadgeOf(view(status as Partial<FwaiSyncBindingStatus>)).kind).toBe(kind);
  });

  it("counts the first upload by bytes when the tree size is known, never reaching 100", () => {
    const upload = (receivedBytes: number, totalBytes: number | null) =>
      syncBadgeOf(
        view({
          state: "initial-upload",
          initialUpload: { receivedFiles: 1, expectedFiles: 4, receivedBytes, totalBytes },
        }),
      );
    expect(upload(50, 200)).toEqual({ kind: "initial-upload", percent: 25 });
    expect(upload(200, 200)).toEqual({ kind: "initial-upload", percent: 99 });
    expect(upload(0, null)).toEqual({ kind: "initial-upload", percent: 25 });
  });

  it("puts the most urgent of a group's bindings first", () => {
    expect(
      mostUrgentBadge([syncBadgeOf(view({})), syncBadgeOf(view({ state: "reconnecting" }))]),
    ).toEqual({ kind: "reconnecting" });
    expect(mostUrgentBadge([])).toBeNull();
  });
});

describe("summaryBadgeOf", () => {
  const summary = (patch: Partial<FwaiSyncBindingSummary>): FwaiSyncBindingSummary => ({
    bindingId: "binding0001",
    remotePath: "/workspace/app",
    online: true,
    lastSeenAt: "2026-12-13T00:00:00.000Z",
    lastFlush: null,
    ...patch,
  });

  it("says when the desktop is away or did not confirm the last flush", () => {
    expect(summaryBadgeOf(summary({ online: false })).kind).toBe("desktop-offline");
    expect(
      summaryBadgeOf(
        summary({
          lastFlush: { outcome: "timeout", at: "2026-12-13T00:00:00.000Z", conflicts: 0 },
        }),
      ).kind,
    ).toBe("unconfirmed");
    expect(summaryBadgeOf(summary({})).kind).toBe("synced");
  });
});

describe("bindingMatchesProject", () => {
  const { binding } = view({});

  it("matches the cloud project by id and the local one by folder", () => {
    const project = (environmentId: EnvironmentId, id: string, workspaceRoot: string) => ({
      environmentId,
      id,
      workspaceRoot,
    });
    expect(bindingMatchesProject(binding, project(CLOUD, "project-cloud", "/x"), LOCAL)).toBe(true);
    expect(bindingMatchesProject(binding, project(CLOUD, "other", "/workspace/app"), LOCAL)).toBe(
      false,
    );
    expect(bindingMatchesProject(binding, project(LOCAL, "p", "/Users/me/app/"), LOCAL)).toBe(true);
    // Another machine's checkout at the same path is not this computer's folder.
    expect(
      bindingMatchesProject(
        binding,
        project("env-other" as EnvironmentId, "p", "/Users/me/app"),
        LOCAL,
      ),
    ).toBe(false);
  });
});

describe("defaultRemotePath", () => {
  it("names the cloud folder after the local one", () => {
    expect(defaultRemotePath("/workspace", "/Users/me/My App/")).toBe("/workspace/My-App");
  });
});
