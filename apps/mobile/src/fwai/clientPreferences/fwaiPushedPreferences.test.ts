import { EMPTY_FWAI_CLIENT_PREFERENCES_PUSH, type ServerSettings } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { Preferences } from "../../persistence/mobile-preferences";
import {
  fwaiPrivacyChanges,
  fwaiPushedPreferencesPatch,
  fwaiRequestedPreferencesPlan,
} from "./fwaiPushedPreferences";

const T1 = "2026-12-20T10:00:00.000Z";
const T2 = "2026-12-20T10:00:01.000Z";

/** Stands in for the phone's checks: only the two fonts it ships. */
const sanitize = (values: Preferences): Preferences => {
  const { fontId, ...rest } = values;
  return fontId === "system" || fontId === "dm-sans" ? values : rest;
};

const config = (settings: Partial<ServerSettings>) => ({
  settings: {
    defaultTheme: "",
    defaultThemeSetAt: "",
    defaultAppearance: "",
    defaultAppearanceSetAt: "",
    fwaiClientPreferences: EMPTY_FWAI_CLIENT_PREFERENCES_PUSH,
    ...settings,
  } as ServerSettings,
});

describe("fwaiPushedPreferencesPatch", () => {
  it("adopts the environment's default theme and mode once, so later choices on the phone stay", () => {
    const configs = [
      config({
        defaultTheme: "ocean",
        defaultThemeSetAt: T1,
        defaultAppearance: "dark",
        defaultAppearanceSetAt: T1,
      }),
    ];
    const patch = fwaiPushedPreferencesPatch({}, configs, sanitize);
    expect(patch).toEqual({
      themeId: "ocean",
      lightThemeId: "ocean",
      darkThemeId: "ocean",
      themeMode: "dark",
      fwaiClientPreferencesAdopted: { "theme/defaultTheme": T1, "theme/defaultAppearance": T1 },
    });
    // The user picks another theme on the phone; the same set does not come back.
    expect(fwaiPushedPreferencesPatch({ ...patch, themeId: "ember" }, configs, sanitize)).toBe(
      null,
    );
  });

  it("takes the stock theme, and skips one the phone cannot show without asking again", () => {
    const stock = fwaiPushedPreferencesPatch(
      {},
      [config({ defaultTheme: "", defaultThemeSetAt: T1 })],
      sanitize,
    );
    expect(stock?.themeId).toBe("t3-code");
    const custom = fwaiPushedPreferencesPatch(
      {},
      [config({ defaultTheme: "my-published-theme", defaultThemeSetAt: T2 })],
      sanitize,
    );
    expect(custom).toEqual({ fwaiClientPreferencesAdopted: { "theme/defaultTheme": T2 } });
  });

  it("applies pushed preferences the phone accepts, once per push", () => {
    const configs = [
      config({
        fwaiClientPreferences: {
          ...EMPTY_FWAI_CLIENT_PREFERENCES_PUSH,
          mobilePreferences: {
            baseFontSize: { value: 18, setAt: T1 },
            fontId: { value: "comic-sans", setAt: T1 },
          },
        },
      }),
    ];
    const patch = fwaiPushedPreferencesPatch({}, configs, sanitize);
    expect(patch).toEqual({
      baseFontSize: 18,
      fwaiClientPreferencesAdopted: {
        "mobilePreferences/baseFontSize": T1,
        "mobilePreferences/fontId": T1,
      },
    });
    expect(fwaiPushedPreferencesPatch({ ...patch, baseFontSize: 15 }, configs, sanitize)).toBe(
      null,
    );
  });
});

describe("fwaiRequestedPreferencesPlan", () => {
  const problem = (key: string, value: unknown) =>
    key === "baseFontSize" && typeof value !== "number" ? "a number" : null;

  it("saves only the values taken, and marks their pushes adopted so none replays them", () => {
    const configs = [
      config({
        fwaiClientPreferences: {
          ...EMPTY_FWAI_CLIENT_PREFERENCES_PUSH,
          mobilePreferences: { baseFontSize: { value: 14, setAt: T2 } },
        },
      }),
    ];
    const plan = fwaiRequestedPreferencesPlan({
      current: { fontId: "system", fwaiClientPreferencesAdopted: { other: T1 } },
      values: {
        webPreferences: { sidebar: true },
        mobilePreferences: { baseFontSize: 20, fontId: "comic-sans", liveActivitiesEnabled: true },
      },
      configs,
      sanitize,
      problem,
    });
    expect(plan).toEqual({
      patch: {
        baseFontSize: 20,
        fwaiClientPreferencesAdopted: { other: T1, "mobilePreferences/baseFontSize": T2 },
      },
      liveActivities: true,
      rejected: ["webPreferences/sidebar", "mobilePreferences/fontId"],
    });
  });

  it("saves nothing when nothing is taken", () => {
    const plan = fwaiRequestedPreferencesPlan({
      current: { fontId: "dm-sans" },
      values: { mobilePreferences: { baseFontSize: "big", liveActivitiesEnabled: "yes" } },
      configs: [],
      sanitize,
      problem,
    });
    expect(plan).toEqual({
      patch: null,
      rejected: ["mobilePreferences/baseFontSize", "mobilePreferences/liveActivitiesEnabled"],
    });
  });
});

describe("fwaiPrivacyChanges", () => {
  it("names each privacy switch a push turned on or off, unset counting as on", () => {
    expect(fwaiPrivacyChanges({}, { crashReportsEnabled: true, themeMode: "dark" })).toEqual({});
    expect(
      fwaiPrivacyChanges(
        {},
        {
          crashReportsEnabled: false,
          connectionTracesEnabled: false,
          liveActivitiesEnabled: false,
        },
      ),
    ).toEqual({ crashReports: false, connectionTraces: false, liveActivities: false });
    expect(
      fwaiPrivacyChanges({ liveActivitiesEnabled: false }, { liveActivitiesEnabled: true }),
    ).toEqual({ liveActivities: true });
  });
});
