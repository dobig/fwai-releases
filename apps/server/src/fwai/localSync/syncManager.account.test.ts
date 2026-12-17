// Bindings of another account's cloud environment stay held after a switch.
import type { FwaiSyncBinding } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { MutagenEngine } from "./mutagenEngine.ts";
import type { MutagenSession } from "./sessionStatus.ts";
import type { ShimSession } from "./shimServer.ts";
import { SyncManager } from "./syncManager.ts";

const ALICE = "env-alice" as FwaiSyncBinding["environmentId"];
const BOB = "env-bob" as FwaiSyncBinding["environmentId"];

const session = (bindingId: string, paused = false): MutagenSession => ({
  identifier: `sync_${bindingId}`,
  labels: { "fwai-binding": bindingId },
  status: "watching",
  successfulCycles: 1,
  paused,
  alpha: { connected: true },
  beta: { connected: true },
});

const binding = (id: string, environmentId: FwaiSyncBinding["environmentId"]): FwaiSyncBinding => ({
  id,
  localPath: `/local/${id}`,
  environmentId,
  remotePath: `/workspace/${id}`,
  ignores: [],
  uploadLimitBytesPerSecond: null,
  paused: false,
  createdAt: "2026-12-13T00:00:00.000Z",
  initialSyncedAt: "2026-12-13T00:00:01.000Z",
});

const makeEngine = (sessions: Array<MutagenSession>) => {
  const calls: Array<string> = [];
  const engine: MutagenEngine = {
    version: "0.18.1",
    list: async () => sessions,
    create: async (created) => {
      calls.push(`create ${created.id}${created.paused ? " paused" : ""}`);
      sessions.push(session(created.id, created.paused));
    },
    pause: async (id) => void calls.push(`pause ${id}`),
    resume: async (id) => void calls.push(`resume ${id}`),
    terminate: async (id) => void calls.push(`terminate ${id}`),
    flush: async (id) => void calls.push(`flush ${id}`),
    monitor: () => () => undefined,
  };
  return { engine, calls };
};

const refusedShim = (bindingId: string) => {
  const stderr: Array<string> = [];
  let exitCode: number | null = null;
  const shim: ShimSession = {
    invocation: { kind: "agent", bindingId, agentVersion: "0.18.1", logLevel: "info" },
    writeStdout: () => true,
    onDrain: () => undefined,
    writeStderr: (text) => void stderr.push(text),
    exit: (code) => void (exitCode = code),
    onStdin: () => undefined,
    onStdinEnd: () => undefined,
    pauseStdin: () => undefined,
    resumeStdin: () => undefined,
    onClose: () => undefined,
  };
  return { shim, stderr, exitCode: () => exitCode };
};

const settle = async () => {
  await vi.advanceTimersByTimeAsync(0);
  for (let index = 0; index < 5; index++) await Promise.resolve();
};

describe("SyncManager account environment", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("holds another account's bindings and resumes them when that account is back", async () => {
    const { engine, calls } = makeEngine([session("aaaaaaaa01"), session("bbbbbbbb01")]);
    const urls: Array<string> = [];
    const manager = new SyncManager({
      engine,
      store: {
        load: () => [binding("aaaaaaaa01", ALICE), binding("bbbbbbbb01", BOB)],
        save: () => undefined,
      },
      requestAgentUrl: async (environmentId) => {
        urls.push(environmentId);
        return null;
      },
      dial: () => ({ probe: () => undefined, close: () => undefined }),
      checkLocalFolder: () => true,
      newId: () => "cccccccc01",
      accountEnvironment: ALICE,
    });
    await manager.start();
    await settle();
    // Bob's session is paused at start, Alice's left running.
    expect(calls).toEqual(["pause bbbbbbbb01"]);
    expect(manager.isActive("aaaaaaaa01")).toBe(true);
    expect(manager.isActive("bbbbbbbb01")).toBe(false);
    expect(manager.status("bbbbbbbb01").state).toBe("paused");

    // Mutagen dialing Bob's environment is turned away before any ticket is asked for.
    const shim = refusedShim("bbbbbbbb01");
    manager.handleShimSession(shim.shim);
    expect(shim.exitCode()).toBe(1);
    expect(shim.stderr.join("")).toContain("another account");
    expect(urls).toEqual([]);

    // The user's resume does not lift the account hold.
    await manager.resume("bbbbbbbb01");
    expect(calls.filter((call) => call === "resume bbbbbbbb01")).toEqual([]);

    calls.length = 0;
    await manager.setAccountEnvironment(BOB);
    await settle();
    expect(calls.toSorted()).toEqual(["pause aaaaaaaa01", "resume bbbbbbbb01"]);
    expect(manager.isActive("aaaaaaaa01")).toBe(false);
    manager.stop();
  });

  it("creates a new session for another account's binding paused", async () => {
    const { engine, calls } = makeEngine([]);
    const manager = new SyncManager({
      engine,
      store: { load: () => [binding("bbbbbbbb01", BOB)], save: () => undefined },
      requestAgentUrl: async () => null,
      dial: () => ({ probe: () => undefined, close: () => undefined }),
      checkLocalFolder: () => true,
      newId: () => "cccccccc01",
      accountEnvironment: ALICE,
    });
    await manager.start();
    await settle();
    // Not created at all while Alice is signed in.
    expect(calls).toEqual([]);
    await manager.setAccountEnvironment(BOB);
    await settle();
    expect(calls).toEqual(["create bbbbbbbb01"]);
    manager.stop();
  });

  it("leaves every binding running while the account is unknown", async () => {
    const { engine, calls } = makeEngine([session("aaaaaaaa01"), session("bbbbbbbb01")]);
    const manager = new SyncManager({
      engine,
      store: {
        load: () => [binding("aaaaaaaa01", ALICE), binding("bbbbbbbb01", BOB)],
        save: () => undefined,
      },
      requestAgentUrl: async () => null,
      dial: () => ({ probe: () => undefined, close: () => undefined }),
      checkLocalFolder: () => true,
      newId: () => "cccccccc01",
    });
    await manager.start();
    await manager.setAccountEnvironment(null);
    await settle();
    expect(calls).toEqual([]);
    expect(manager.isActive("bbbbbbbb01")).toBe(true);
    manager.stop();
  });
});
