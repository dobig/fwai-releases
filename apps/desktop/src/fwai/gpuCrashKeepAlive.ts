import type * as Electron from "electron";

const GPU_CRASH_LIMIT_SWITCH = "disable-gpu-process-crash-limit";

type GpuCrashApp = Pick<Electron.App, "on" | "off" | "getGPUInfo"> & {
  readonly commandLine: Pick<Electron.CommandLine, "appendSwitch">;
};

// Chromium aborts this process, and the local server and agents with it, once the GPU process keeps
// crashing in its last fallback mode. The switch also stops the fallback to software rendering, so
// it waits for that mode. Chromium reads it at each crash, so appending it after startup works.
export function keepAliveAfterLastGpuFallback(app: GpuCrashApp): void {
  const onChildProcessGone = (_event: Electron.Event, details: Electron.Details): void => {
    if (details.type !== "GPU") return;
    // Rejects only in the last mode, where Chromium blocks GPU access. Feature statuses can't tell:
    // they read as disabled in software GL too until its GPU process has started.
    app.getGPUInfo("basic").catch(() => {
      app.off("child-process-gone", onChildProcessGone);
      app.commandLine.appendSwitch(GPU_CRASH_LIMIT_SWITCH);
    });
  };
  app.on("child-process-gone", onChildProcessGone);
}
