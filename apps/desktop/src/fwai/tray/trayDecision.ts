/** Whether this desktop shows tray icons; Linux desktops without a StatusNotifier host do not. */
export type FwaiTraySupport = "available" | "unavailable" | "unknown";

export interface FwaiTrayPreferences {
  /** Off by default: closing the last window leaves the app in the tray. */
  readonly quitOnWindowClose: boolean;
  /** The one-time notice about what closing the last window does has been shown. */
  readonly closeNoticeShown: boolean;
}

export const DEFAULT_FWAI_TRAY_PREFERENCES: FwaiTrayPreferences = {
  quitOnWindowClose: false,
  closeNoticeShown: false,
};

/**
 * - `in-tray`: still running, quit from the tray.
 * - `no-tray-running`: still running without a tray; launching the app again shows its window.
 * - `no-tray-quit`: quitting, which stops sync and local commands.
 */
export type FwaiTrayCloseNotice = "in-tray" | "no-tray-running" | "no-tray-quit";

export interface FwaiLastWindowClosedDecision {
  readonly quit: boolean;
  readonly showTray: boolean;
  readonly notice: FwaiTrayCloseNotice | null;
}

/**
 * What closing the last window does on Windows and Linux. A tray that cannot be detected counts
 * as present; on a desktop known to have none, the first close says what closing does.
 */
export function decideOnLastWindowClosed(input: {
  readonly preferences: FwaiTrayPreferences;
  readonly traySupport: FwaiTraySupport;
}): FwaiLastWindowClosedDecision {
  const { preferences, traySupport } = input;
  const firstClose = !preferences.closeNoticeShown;
  if (traySupport === "unavailable") {
    return preferences.quitOnWindowClose
      ? { quit: true, showTray: false, notice: firstClose ? "no-tray-quit" : null }
      : { quit: false, showTray: false, notice: firstClose ? "no-tray-running" : null };
  }
  if (preferences.quitOnWindowClose) return { quit: true, showTray: false, notice: null };
  return { quit: false, showTray: true, notice: firstClose ? "in-tray" : null };
}

/** Parses `NameHasOwner` output from `gdbus` (`(true,)`) or `dbus-send` (`boolean true`). */
export function parseNameHasOwner(output: string): boolean | null {
  if (/\(true,?\)|boolean true/.test(output)) return true;
  if (/\(false,?\)|boolean false/.test(output)) return false;
  return null;
}
