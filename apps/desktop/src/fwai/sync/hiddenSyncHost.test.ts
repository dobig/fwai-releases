import { describe, expect, it } from "vite-plus/test";

import { HIDDEN_HOST_RESPAWN_MS, HiddenSyncHost } from "./hiddenSyncHost.ts";

interface FakeWindow {
  destroyed: boolean;
  readonly sent: Array<[string, unknown]>;
  readonly gone: () => void;
}

const harness = (options: { bindings?: boolean; appWindows?: number } = {}) => {
  const state = {
    bindings: options.bindings ?? true,
    appWindows: options.appWindows ?? 0,
    failCreate: false,
  };
  const windows: FakeWindow[] = [];
  const timers: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const host = new HiddenSyncHost({
    hasBindings: () => state.bindings,
    hasAppWindow: () => state.appWindows > 0,
    createWindow: (onGone) => {
      if (state.failCreate) return null;
      const window: FakeWindow = { destroyed: false, sent: [], gone: onGone };
      windows.push(window);
      return {
        send: (channel, payload) => window.sent.push([channel, payload]),
        destroy: () => {
          window.destroyed = true;
        },
      };
    },
    schedule: (ms, run) => {
      const timer = { ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    log: () => undefined,
  });
  const live = () => windows.filter((window) => !window.destroyed);
  const closeAppWindows = () => {
    state.appWindows = 0;
    host.allWindowsClosed();
  };
  const openAppWindow = () => {
    state.appWindows += 1;
    host.windowOpened();
  };
  const runTimers = () => {
    for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
  };
  return { host, state, windows, timers, live, closeAppWindows, openAppWindow, runTimers };
};

describe("HiddenSyncHost", () => {
  it("does not start without a binding", () => {
    const test = harness({ bindings: false, appWindows: 1 });
    test.closeAppWindows();
    expect(test.windows).toHaveLength(0);
    expect(test.host.current).toBeNull();
  });

  it("starts one hidden host when the last window closes", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.host.allWindowsClosed();
    test.host.bindingsChanged();
    expect(test.live()).toHaveLength(1);
    test.host.current?.send("access", { requestId: "1" });
    expect(test.windows[0]?.sent).toEqual([["access", { requestId: "1" }]]);
  });

  it("does not start while an app window is still open", () => {
    const test = harness({ appWindows: 2 });
    test.host.allWindowsClosed();
    expect(test.windows).toHaveLength(0);
  });

  it("does not start before any window closed, even with no window yet", () => {
    const test = harness({ appWindows: 0 });
    test.host.bindingsChanged();
    test.host.windowOpened();
    expect(test.windows).toHaveLength(0);
  });

  it("hands sync back when a window reopens, and takes it again when that closes", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.openAppWindow();
    expect(test.live()).toHaveLength(0);
    expect(test.host.current).toBeNull();
    test.closeAppWindows();
    expect(test.live()).toHaveLength(1);
    expect(test.windows).toHaveLength(2);
  });

  it("ignores windows that are not app windows, like its own", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.host.windowOpened();
    expect(test.live()).toHaveLength(1);
  });

  it("stops when the last binding goes and starts when one comes back", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.state.bindings = false;
    test.host.bindingsChanged();
    expect(test.live()).toHaveLength(0);
    test.state.bindings = true;
    test.host.bindingsChanged();
    expect(test.live()).toHaveLength(1);
  });

  it("closes the host on quit and never starts another", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.host.stop();
    expect(test.live()).toHaveLength(0);
    test.host.allWindowsClosed();
    test.host.bindingsChanged();
    expect(test.live()).toHaveLength(0);
  });

  it("restarts a crashed host after a pause, not at once", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.windows[0]?.gone();
    expect(test.live()).toHaveLength(0);
    test.host.bindingsChanged();
    expect(test.live()).toHaveLength(0);
    expect(test.timers.map((timer) => timer.ms)).toEqual([HIDDEN_HOST_RESPAWN_MS]);
    test.runTimers();
    expect(test.live()).toHaveLength(1);
  });

  it("does not restart a crashed host once a window took over", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.windows[0]?.gone();
    test.openAppWindow();
    test.runTimers();
    expect(test.live()).toHaveLength(0);
  });

  it("ignores the close of a host it destroyed itself", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.openAppWindow();
    test.windows[0]?.gone();
    expect(test.timers).toHaveLength(0);
  });

  it("retries a host that could not open", () => {
    const test = harness({ appWindows: 1 });
    test.state.failCreate = true;
    test.closeAppWindows();
    expect(test.timers).toHaveLength(1);
    test.state.failCreate = false;
    test.runTimers();
    expect(test.live()).toHaveLength(1);
  });

  it("cancels a pending restart on quit", () => {
    const test = harness({ appWindows: 1 });
    test.closeAppWindows();
    test.windows[0]?.gone();
    test.host.stop();
    expect(test.timers[0]?.cancelled).toBe(true);
  });
});
