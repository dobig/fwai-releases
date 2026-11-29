import { powerMonitor, type BrowserWindow } from "electron";

// Focus changes stand in for occlusion, which Electron reports through `isVisible` but no event.
const WINDOW_EVENTS = ["show", "hide", "minimize", "restore", "focus", "blur"] as const;
const POWER_EVENTS = ["lock-screen", "unlock-screen", "suspend", "resume"] as const;

/**
 * Guests paint only while the main window does: shown, not minimized or covered, and the
 * session unlocked and awake. On macOS `isVisible` is false while the window is occluded,
 * which includes a locked screen. The server's first-frame watchdog catches what this misses.
 */
export function trackMainWindowPaintability(
  window: BrowserWindow,
  report: (paintable: boolean) => void,
): () => void {
  let locked = false;
  let asleep = false;
  const sync = () =>
    report(
      !window.isDestroyed() && window.isVisible() && !window.isMinimized() && !locked && !asleep,
    );
  const onPower = {
    "lock-screen": () => {
      locked = true;
      sync();
    },
    "unlock-screen": () => {
      locked = false;
      sync();
    },
    suspend: () => {
      asleep = true;
      sync();
    },
    resume: () => {
      asleep = false;
      sync();
    },
  } satisfies Record<(typeof POWER_EVENTS)[number], () => void>;
  for (const event of WINDOW_EVENTS) window.on(event as "show", sync);
  for (const event of POWER_EVENTS) powerMonitor.on(event as "lock-screen", onPower[event]);
  const stop = () => {
    for (const event of WINDOW_EVENTS) window.off(event as "show", sync);
    for (const event of POWER_EVENTS) powerMonitor.off(event as "lock-screen", onPower[event]);
  };
  window.once("closed", () => {
    stop();
    report(false);
  });
  sync();
  return stop;
}
