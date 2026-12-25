import {
  type FwaiAdoptedClientPreferences,
  fwaiAdoptedAfterOwnWrite,
  fwaiClientPreferencesToAdopt,
  fwaiNewestTimedDefault,
} from "@t3tools/client-runtime/fwai/client-preferences";
import type { ServerConfig } from "@t3tools/contracts";

import {
  createMobileThemePairPatch,
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_THEME_IDS,
  type MobileThemeId,
} from "../../lib/mobileTheme";
import type { Preferences } from "../../persistence/mobile-preferences";

const THEME_KEY = "theme/defaultTheme";
const APPEARANCE_KEY = "theme/defaultAppearance";

const isMobileThemeId = (value: string): value is MobileThemeId =>
  (MOBILE_THEME_IDS as ReadonlyArray<string>).includes(value);

/** What to save so the phone has every push it has not adopted yet; null when there is none. */
export function fwaiPushedPreferencesPatch(
  current: Preferences,
  configs: ReadonlyArray<Pick<ServerConfig, "settings">>,
  /** The phone's own checks; what they drop is not applied. */
  sanitize: (values: Preferences) => Preferences,
): Partial<Preferences> | null {
  const before: FwaiAdoptedClientPreferences = current.fwaiClientPreferencesAdopted ?? {};
  const adoption = fwaiClientPreferencesToAdopt({
    pushes: configs.map(({ settings }) => settings.fwaiClientPreferences),
    blocks: ["mobilePreferences"],
    adopted: before,
  });
  const theme = fwaiNewestTimedDefault(
    configs.map(({ settings }) => ({
      value: settings.defaultTheme,
      setAt: settings.defaultThemeSetAt,
    })),
    before[THEME_KEY],
  );
  const appearance = fwaiNewestTimedDefault(
    configs.map(({ settings }) => ({
      value: settings.defaultAppearance,
      setAt: settings.defaultAppearanceSetAt,
    })),
    before[APPEARANCE_KEY],
  );
  if (adoption === null && theme === null && appearance === null) return null;

  const adopted: Record<string, string> = { ...(adoption?.adopted ?? before) };
  const patch: Record<string, unknown> = {};
  const pushed = adoption?.values.mobilePreferences ?? {};
  // A value the phone cannot take stays adopted, so it is not tried again.
  const accepted = sanitize(pushed as Preferences) as Record<string, unknown>;
  for (const key of Object.keys(pushed)) {
    if (key in accepted) patch[key] = accepted[key];
  }
  if (theme !== null) {
    adopted[THEME_KEY] = theme.setAt;
    // The stock theme is empty; a theme published only for web and desktop has no phone version.
    const themeId = theme.value === "" ? DEFAULT_MOBILE_THEME_ID : theme.value;
    if (isMobileThemeId(themeId)) Object.assign(patch, createMobileThemePairPatch(themeId));
  }
  if (appearance !== null) {
    adopted[APPEARANCE_KEY] = appearance.setAt;
    if (appearance.value !== "") patch.themeMode = appearance.value;
  }
  return { ...(patch as Partial<Preferences>), fwaiClientPreferencesAdopted: adopted };
}

const LIVE_ACTIVITIES = "liveActivitiesEnabled";

export interface FwaiRequestedPreferencesPlan {
  /** What to save; null when nothing is taken. */
  readonly patch: Partial<Preferences> | null;
  /** Live Activities, which go through their own switch's flow, not the save. */
  readonly liveActivities?: boolean;
  /** `block/key` of each value the phone does not take: another client's block, or invalid. */
  readonly rejected: ReadonlyArray<string>;
}

/**
 * What a tool's values for this phone save, checked as a push is. A key taken is also marked
 * adopted up to the phone's newest push of it, so an older push never overwrites it later.
 */
export function fwaiRequestedPreferencesPlan(input: {
  readonly current: Preferences;
  readonly values: {
    readonly clientSettings?: Readonly<Record<string, unknown>>;
    readonly webPreferences?: Readonly<Record<string, unknown>>;
    readonly mobilePreferences?: Readonly<Record<string, unknown>>;
  };
  readonly configs: ReadonlyArray<Pick<ServerConfig, "settings">>;
  readonly sanitize: (values: Preferences) => Preferences;
  /** The contract's check of a mobile value; a reason, or null when it is fine. */
  readonly problem: (key: string, value: unknown) => string | null;
}): FwaiRequestedPreferencesPlan {
  const rejected = [
    ...Object.keys(input.values.clientSettings ?? {}).map((key) => `clientSettings/${key}`),
    ...Object.keys(input.values.webPreferences ?? {}).map((key) => `webPreferences/${key}`),
  ];
  const candidates: Record<string, unknown> = {};
  let liveActivities: boolean | undefined;
  for (const [key, value] of Object.entries(input.values.mobilePreferences ?? {})) {
    if (input.problem(key, value) !== null) rejected.push(`mobilePreferences/${key}`);
    else if (key !== LIVE_ACTIVITIES) candidates[key] = value;
    else if (typeof value === "boolean") liveActivities = value;
    else rejected.push(`mobilePreferences/${key}`);
  }
  // Only the values themselves: a key the checks drop or change is not taken.
  const sanitized = input.sanitize(candidates as Preferences) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(candidates)) {
    if (key in sanitized && JSON.stringify(sanitized[key]) === JSON.stringify(value)) {
      patch[key] = sanitized[key];
    } else {
      rejected.push(`mobilePreferences/${key}`);
    }
  }
  const taken = [...Object.keys(patch), ...(liveActivities === undefined ? [] : [LIVE_ACTIVITIES])];
  const adopted = fwaiAdoptedAfterOwnWrite({
    pushes: input.configs.map(({ settings }) => settings.fwaiClientPreferences),
    keys: taken.map((key) => `mobilePreferences/${key}`),
    adopted: input.current.fwaiClientPreferencesAdopted ?? {},
  });
  if (adopted !== null) patch.fwaiClientPreferencesAdopted = adopted;
  return {
    patch: Object.keys(patch).length === 0 ? null : (patch as Partial<Preferences>),
    ...(liveActivities === undefined ? {} : { liveActivities }),
    rejected,
  };
}

const PRIVACY_SWITCHES = {
  crashReports: "crashReportsEnabled",
  connectionTraces: "connectionTracesEnabled",
  liveActivities: "liveActivitiesEnabled",
} as const;

/**
 * The privacy switches that turned on or off between two saved states (unset is on), so an adopted
 * push takes effect at once, as the settings screen's own change does.
 */
export function fwaiPrivacyChanges(
  before: Preferences,
  after: Preferences,
): Partial<Record<keyof typeof PRIVACY_SWITCHES, boolean>> {
  const changes: Partial<Record<keyof typeof PRIVACY_SWITCHES, boolean>> = {};
  for (const [name, key] of Object.entries(PRIVACY_SWITCHES)) {
    const on = after[key] !== false;
    if ((before[key] !== false) !== on) changes[name as keyof typeof PRIVACY_SWITCHES] = on;
  }
  return changes;
}
