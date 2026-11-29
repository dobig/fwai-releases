import * as NodeEvents from "node:events";

import { expect, it, vi } from "vite-plus/test";

const power = new NodeEvents.EventEmitter();
vi.mock("electron", () => ({ powerMonitor: power }));

const { trackMainWindowPaintability } = await import("./MainWindowPaintability.ts");

function makeWindow() {
  const events = new NodeEvents.EventEmitter();
  const state = { visible: true, minimized: false, destroyed: false };
  const window = {
    on: (event: string, listener: () => void) => events.on(event, listener),
    off: (event: string, listener: () => void) => events.off(event, listener),
    once: (event: string, listener: () => void) => events.once(event, listener),
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    isDestroyed: () => state.destroyed,
  };
  return { window: window as unknown as Electron.BrowserWindow, events, state };
}

it("reports the window unpaintable while hidden, minimized, locked or asleep", () => {
  const { window, events, state } = makeWindow();
  const reports: Array<boolean> = [];
  const stop = trackMainWindowPaintability(window, (paintable) => reports.push(paintable));

  state.minimized = true;
  events.emit("minimize");
  state.minimized = false;
  events.emit("restore");
  power.emit("lock-screen");
  power.emit("unlock-screen");
  state.visible = false;
  events.emit("hide");
  state.visible = true;
  events.emit("show");
  power.emit("suspend");
  power.emit("resume");
  state.visible = false;
  events.emit("blur");

  expect(reports).toEqual([true, false, true, false, true, false, true, false, true, false]);
  stop();
});

it("stops listening and reports unpaintable once the window closes", () => {
  const { window, events, state } = makeWindow();
  const reports: Array<boolean> = [];
  trackMainWindowPaintability(window, (paintable) => reports.push(paintable));

  state.destroyed = true;
  events.emit("closed");
  power.emit("unlock-screen");

  expect(reports).toEqual([true, false]);
  expect(power.listenerCount("unlock-screen")).toBe(0);
});
