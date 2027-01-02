import type * as Electron from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import { keepAliveAfterLastGpuFallback } from "./gpuCrashKeepAlive.ts";

type Listener = (event: Electron.Event, details: Electron.Details) => void;

function fakeApp(gpuAccess: () => Promise<unknown>) {
  const listeners = new Set<Listener>();
  const appendSwitch = vi.fn();
  const getGPUInfo = vi.fn(gpuAccess);
  const app = {
    on: (_: "child-process-gone", listener: Listener) => listeners.add(listener),
    off: (_: "child-process-gone", listener: Listener) => listeners.delete(listener),
    getGPUInfo,
    commandLine: { appendSwitch },
  };
  keepAliveAfterLastGpuFallback(
    app as unknown as Parameters<typeof keepAliveAfterLastGpuFallback>[0],
  );
  const gone = async (type: Electron.Details["type"]) => {
    for (const listener of listeners) {
      listener({} as Electron.Event, { type, reason: "crashed", exitCode: 1 } as Electron.Details);
    }
    await Promise.resolve();
    await Promise.resolve();
  };
  return { listeners, appendSwitch, getGPUInfo, gone };
}

describe("keepAliveAfterLastGpuFallback", () => {
  it("leaves the crash limit on while Chromium can still fall back to software rendering", async () => {
    const app = fakeApp(() => Promise.resolve({}));

    await app.gone("GPU");
    await app.gone("GPU");

    expect(app.getGPUInfo).toHaveBeenCalledTimes(2);
    expect(app.appendSwitch).not.toHaveBeenCalled();
    expect(app.listeners.size).toBe(1);
  });

  it("lifts the crash limit once the GPU process crashes in the last fallback mode", async () => {
    const app = fakeApp(() => Promise.reject(new Error("GPU access not allowed.")));

    await app.gone("GPU");
    await app.gone("GPU");

    expect(app.appendSwitch).toHaveBeenCalledTimes(1);
    expect(app.appendSwitch).toHaveBeenCalledWith("disable-gpu-process-crash-limit");
    expect(app.listeners.size).toBe(0);
  });

  it("ignores other child processes", async () => {
    const app = fakeApp(() => Promise.reject(new Error("GPU access not allowed.")));

    await app.gone("Utility");

    expect(app.getGPUInfo).not.toHaveBeenCalled();
    expect(app.appendSwitch).not.toHaveBeenCalled();
  });
});
