import { FWAI_WEB_PROJECT_ORDER_KEY } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { getCustomThemes, parseThemeFile, THEME_FILE_VERSION } from "../../themePalette";
import { useUiStateStore } from "../../uiStateStore";
import { FWAI_WEB_PREFERENCES } from "./webPreferences";

const adopt = (key: keyof typeof FWAI_WEB_PREFERENCES, value: unknown) => {
  const preference = FWAI_WEB_PREFERENCES[key];
  const checked = preference.check(value);
  if (Option.isSome(checked)) preference.apply(checked.value);
  return Option.isSome(checked);
};

/** Counts change notices until disposed. */
const watch = (key: keyof typeof FWAI_WEB_PREFERENCES) => {
  const changes = { count: 0 };
  const unsubscribe = FWAI_WEB_PREFERENCES[key].subscribe(() => changes.count++);
  return { changes, [Symbol.dispose]: unsubscribe };
};

const cleanStorage = () => ({ [Symbol.dispose]: () => window.localStorage.clear() });

describe("web preferences a push can set", () => {
  it("applies only values their owner reads, and reports only what is in effect", () => {
    using _storage = cleanStorage();
    const typography = FWAI_WEB_PREFERENCES["t3code:typography-advanced"];
    expect(adopt("t3code:typography-advanced", "yes")).toBe(false);
    expect(typography.read()).toBeUndefined();

    expect(adopt("t3code:typography-advanced", true)).toBe(true);
    expect(typography.read()).toBe(true);

    // Stored by something else in a form its reader rejects: nothing is in effect.
    window.localStorage.setItem("t3code:typography-advanced", JSON.stringify("yes"));
    expect(typography.read()).toBeUndefined();

    expect(adopt("t3code:usage-page-preferences:v1", { metric: "tokens", windowDays: 3 })).toBe(
      false,
    );
    expect(adopt("t3code.hiddenNavigationEntries", ["not-an-entry"])).toBe(false);
    expect(adopt("t3code:voice-audio-grant:v1", { pending: {}, previous: null })).toBe(false);
  });

  it("tells open readers about an adopted value and about local saves", () => {
    using _storage = cleanStorage();
    using watched = watch("t3code:usage-page-preferences:v1");
    const { changes } = watched;
    expect(adopt("t3code:usage-page-preferences:v1", { metric: "tokens", windowDays: 7 })).toBe(
      true,
    );
    expect(changes.count).toBe(1);
    expect(FWAI_WEB_PREFERENCES["t3code:usage-page-preferences:v1"].read()).toEqual({
      metric: "tokens",
      windowDays: 7,
    });
  });

  it("refreshes the cached theme library and reports it", () => {
    using _storage = cleanStorage();
    expect(getCustomThemes()).toEqual([]);
    using watched = watch("t3code:themes:v1");
    const { changes } = watched;
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      id: "rosewood",
      name: "Rosewood",
      appearance: "light",
      colors: { canvas: "#f8fbff", accent: "#5b6cff" },
    });
    expect(adopt("t3code:themes:v1", [JSON.parse(JSON.stringify(theme))])).toBe(true);

    expect(getCustomThemes().map(({ id }) => id)).toEqual(["rosewood"]);
    expect(changes.count).toBeGreaterThan(0);
    expect(FWAI_WEB_PREFERENCES["t3code:themes:v1"].read()).toMatchObject([{ id: "rosewood" }]);
    expect(adopt("t3code:themes:v1", { id: "not-a-list" })).toBe(false);
  });

  it("sets the project order and keeps the window's other UI state", () => {
    useUiStateStore.setState({ threadLastVisitedAtById: { t1: "2026-12-20T00:00:00.000Z" } });
    using _storage = cleanStorage();
    using watched = watch(FWAI_WEB_PROJECT_ORDER_KEY);
    const { changes } = watched;

    expect(adopt(FWAI_WEB_PROJECT_ORDER_KEY, ["project-b", "project-a"])).toBe(true);
    expect(useUiStateStore.getState().projectOrder).toEqual(["project-b", "project-a"]);
    expect(useUiStateStore.getState().threadLastVisitedAtById).toEqual({
      t1: "2026-12-20T00:00:00.000Z",
    });
    expect(FWAI_WEB_PREFERENCES[FWAI_WEB_PROJECT_ORDER_KEY].read()).toEqual([
      "project-b",
      "project-a",
    ]);
    expect(changes.count).toBe(1);
    expect(adopt(FWAI_WEB_PROJECT_ORDER_KEY, [1, 2])).toBe(false);
  });
});
