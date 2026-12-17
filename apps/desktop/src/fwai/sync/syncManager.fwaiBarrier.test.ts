// The bindings-changed signal the window uses to register bindings with each environment.
import type { FwaiSyncBinding } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { MutagenEngine } from "./mutagenEngine.ts";
import { SyncManager } from "./syncManager.ts";

const ENV = "env-1" as FwaiSyncBinding["environmentId"];

const engine: MutagenEngine = {
  version: "0.18.1",
  list: async () => [],
  create: async () => undefined,
  pause: async () => undefined,
  resume: async () => undefined,
  terminate: async () => undefined,
  flush: async () => undefined,
  monitor: () => () => undefined,
} as unknown as MutagenEngine;

describe("SyncManager.onBindingsChanged", () => {
  it("fires when a binding is created, changed or removed, and not after unsubscribing", async () => {
    let saved: ReadonlyArray<FwaiSyncBinding> = [];
    const manager = new SyncManager({
      engine,
      store: { load: () => saved, save: (bindings) => void (saved = bindings) },
      requestAgentUrl: async () => null,
      dial: () => ({ probe: () => undefined, close: () => undefined }),
      checkLocalFolder: () => true,
      newId: () => "bbbbbbbb01",
    });
    let changes = 0;
    const unsubscribe = manager.onBindingsChanged(() => void changes++);
    const view = await manager.create({
      localPath: "/local/app",
      environmentId: ENV,
      remotePath: "/workspace/app",
    });
    expect(changes).toBe(1);
    manager.setUploadLimit(view.binding.id, 1_000);
    expect(changes).toBe(2);
    await manager.remove(view.binding.id);
    expect(changes).toBe(3);
    unsubscribe();
    await manager.create({ localPath: "/local/b", environmentId: ENV, remotePath: "/workspace/b" });
    expect(changes).toBe(3);
    manager.stop();
  });
});
