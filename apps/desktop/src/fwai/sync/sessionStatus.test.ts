import { describe, expect, it } from "vite-plus/test";

import {
  completedFirstCycle,
  decodeMutagenSessionList,
  type MutagenSession,
  projectStatus,
} from "./sessionStatus.ts";

const session = (patch: Partial<MutagenSession> = {}): MutagenSession => ({
  identifier: "sync_1",
  status: "watching",
  successfulCycles: 3,
  alpha: { connected: true, scanned: true, files: 10, totalFileSize: 1000 },
  beta: { connected: true, scanned: true },
  ...patch,
});

const project = (
  value: MutagenSession | null,
  options: { paused?: boolean; initialDone?: boolean; error?: string | null } = {},
) =>
  projectStatus({
    bindingId: "abcdefgh12",
    session: value,
    bindingPaused: options.paused ?? false,
    initialSyncDone: options.initialDone ?? true,
    managerError: options.error ?? null,
    now: "2026-12-13T00:00:00.000Z",
  });

describe("projectStatus", () => {
  it("is starting before a session exists, and an error once creating it failed", () => {
    expect(project(null).state).toBe("starting");
    expect(project(null, { error: "no route" })).toMatchObject({
      state: "error",
      lastError: "no route",
    });
    expect(project(null, { paused: true }).state).toBe("paused");
  });

  it("reads watching with both sides connected as synced with nothing pending", () => {
    expect(project(session())).toMatchObject({
      state: "synced",
      pendingFiles: 0,
      localConnected: true,
      cloudConnected: true,
      successfulCycles: 3,
    });
  });

  it("reads a disconnected side or a connecting status as reconnecting", () => {
    expect(project(session({ beta: { connected: false } })).state).toBe("reconnecting");
    expect(project(session({ status: "connecting-beta" })).state).toBe("reconnecting");
    expect(project(session({ status: "disconnected" })).state).toBe("reconnecting");
  });

  it("reports the first transfer as the initial upload, with progress", () => {
    const staging = session({
      status: "staging-beta",
      successfulCycles: 0,
      beta: {
        connected: true,
        stagingProgress: { receivedFiles: 20, expectedFiles: 200, totalReceivedSize: 4096 },
      },
    });
    expect(project(staging, { initialDone: false })).toMatchObject({
      state: "initial-upload",
      pendingFiles: 180,
      initialUpload: {
        receivedFiles: 20,
        expectedFiles: 200,
        receivedBytes: 4096,
        totalBytes: 1000,
      },
    });
    expect(project(staging, { initialDone: true })).toMatchObject({
      state: "syncing",
      pendingFiles: 180,
      initialUpload: null,
    });
  });

  it("treats a paused session or binding as paused", () => {
    expect(project(session({ paused: true })).state).toBe("paused");
    expect(project(session(), { paused: true }).state).toBe("paused");
  });

  it("explains Mutagen's safety halts", () => {
    expect(project(session({ status: "halted-on-root-emptied" }))).toMatchObject({
      state: "error",
      lastError: "Sync stopped: one side's folder was emptied.",
    });
  });

  it("maps conflicts and problems to local and cloud sides", () => {
    const status = project(
      session({
        conflicts: [
          {
            root: "both.txt",
            alphaChanges: [{ path: "both.txt", new: { kind: "file" } }],
            betaChanges: [{ path: "both.txt", new: null }],
          },
        ],
        alpha: { connected: true, scanProblems: [{ path: "abs", error: "absolute symlink" }] },
        beta: { connected: true, transitionProblems: [{ path: "a.txt", error: "file exists" }] },
      }),
    );
    expect(status.conflicts).toEqual([
      {
        root: "both.txt",
        localChanges: [{ path: "both.txt", kind: "file" }],
        cloudChanges: [{ path: "both.txt", kind: null }],
      },
    ]);
    expect(status.problems).toEqual([
      { side: "local", path: "abs", error: "absolute symlink" },
      { side: "cloud", path: "a.txt", error: "file exists" },
    ]);
  });
});

describe("decodeMutagenSessionList", () => {
  it("reads Mutagen 0.18's JSON template output and ignores fields it does not know", () => {
    const [decoded] = decodeMutagenSessionList(
      JSON.stringify([
        {
          identifier: "sync_x",
          version: 1,
          labels: { "fwai-binding": "abcdefgh12" },
          alpha: { protocol: "local", connected: true, ignore: {} },
          beta: { protocol: "ssh", connected: false },
          mode: "two-way-safe",
          status: "connecting-beta",
          paused: false,
        },
      ]),
    );
    expect(decoded?.labels).toEqual({ "fwai-binding": "abcdefgh12" });
    expect(decoded?.beta.connected).toBe(false);
  });
});

describe("completedFirstCycle", () => {
  it("needs a successful cycle while watching with both sides connected", () => {
    expect(completedFirstCycle(session())).toBe(true);
    expect(completedFirstCycle(session({ successfulCycles: 0 }))).toBe(false);
    expect(completedFirstCycle(session({ status: "scanning" }))).toBe(false);
  });
});
