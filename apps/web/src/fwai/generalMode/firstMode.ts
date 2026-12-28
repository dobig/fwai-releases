// fwai: the mode where the saved settings do not say it (dobig/fwai_code#845). Settings saved before
// the modes existed decode as professional (`FwaiClientSettingsFields`); this covers the rest, and
// with it the first language (dobig/fwai_code#849).
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

/**
 * This browser's mode, "professional" or "general", apart from the settings: a new user has none
 * saved yet, and a tab still running a version without modes drops the mode from those it saves.
 */
const MODE_KEY = "fwai:mode:v1";

/**
 * What versions before the modes left in this browser once someone used them: an account sign-in,
 * and the project of the last thread or draft opened. Loading the app writes neither. Both names
 * are what those versions wrote, so they stay as they are if the app renames its own.
 */
const EARLIER_USE_KEYS = ["fwai:account-session", "t3code:last-used-project:v1"];

function readMode(): boolean | null {
  try {
    const mode = window.localStorage.getItem(MODE_KEY);
    return mode === "professional" ? true : mode === "general" ? false : null;
  } catch {
    return null;
  }
}

export function rememberMode({
  fwaiProfessionalMode,
}: Pick<ClientSettings, "fwaiProfessionalMode">) {
  try {
    window.localStorage.setItem(MODE_KEY, fwaiProfessionalMode ? "professional" : "general");
  } catch {
    // Without storage the settings are not kept either.
  }
}

/** Whether the settings saved under `key` hold a mode: decoding fills in a missing one. */
function savedWithMode(key: string): boolean {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
    return typeof saved === "object" && saved !== null && "fwaiProfessionalMode" in saved;
  } catch {
    return false;
  }
}

/** The settings as saved in this browser, with its known mode where another tab dropped it. */
export function withKnownMode(settings: ClientSettings | null, key: string): ClientSettings | null {
  if (settings === null) return null;
  const known = readMode();
  if (known === settings.fwaiProfessionalMode) return settings;
  if (savedWithMode(key)) {
    rememberMode(settings);
    return settings;
  }
  return known === null ? settings : { ...settings, fwaiProfessionalMode: known };
}

/**
 * Decided once and kept, as a new user soon leaves the same traces as an earlier one. A desktop
 * sign-in is no trace: it is in the keychain, where "none" and "not readable now" look the same.
 */
export function settingsWithoutSavedOnes(): ClientSettings {
  let professional = readMode();
  if (professional === null) {
    try {
      professional = EARLIER_USE_KEYS.some((name) => window.localStorage.getItem(name) !== null);
      rememberMode({ fwaiProfessionalMode: professional });
    } catch {
      // Without storage nothing was left, and nothing can be kept.
    }
  }
  return professional
    ? { ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode: true, language: "en" }
    : DEFAULT_CLIENT_SETTINGS;
}

/**
 * The desktop's menus take the language from its settings file, and cannot tell who is new. Saved
 * through the settings' own queue, so that a change made meanwhile is written after it.
 */
export function saveFirstSettings(save: (patch: {}) => Promise<void>): void {
  if (globalThis.window?.desktopBridge) void save({});
}
