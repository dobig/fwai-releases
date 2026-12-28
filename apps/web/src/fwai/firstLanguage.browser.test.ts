import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { getLocale } from "gt-react";
import { expect, it } from "vite-plus/test";

import { stubGlobal } from "../../test/render";
import { __resetClientSettingsPersistenceForTests } from "../hooks/useSettings";
import { startI18n, whenLocaleReady } from "../i18n/runtime";

/** A page load on a computer set to `systemLanguages`, with what the browser has stored. */
function openPage(stored: Readonly<Record<string, string>>, systemLanguages: string[]): Disposable {
  __resetClientSettingsPersistenceForTests();
  localStorage.clear();
  for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
  Object.defineProperty(navigator, "languages", { value: systemLanguages, configurable: true });
  // The test setup makes English the default; the app's own default is what counts here.
  Object.assign(DEFAULT_CLIENT_SETTINGS, { language: "system" });
  return {
    [Symbol.dispose]() {
      Object.assign(DEFAULT_CLIENT_SETTINGS, { language: "en" });
      Reflect.deleteProperty(navigator, "languages");
      localStorage.clear();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

it.each([
  ["a new user", {}, ["zh-CN"], "zh"],
  ["a new user whose language the app lacks", {}, ["nl-NL"], "en"],
  ["an earlier user", { "t3code:last-used-project:v1": '"a"' }, ["zh-CN"], "en"],
  ["settings without a language", { "t3code:client-settings:v1": "{}" }, ["zh-CN"], "en"],
  ["a chosen language", { "t3code:client-settings:v1": '{"language":"de"}' }, ["zh-CN"], "de"],
])("settles the language before the first paint for %s", async (_label, stored, system, shown) => {
  using _page = openPage(stored, system);
  startI18n();
  await whenLocaleReady();
  expect(getLocale()).toBe(shown);
});

it.each([
  ["a saved English", "en", "en"],
  ["that nothing is saved", null, "zh"],
])("does not paint while the desktop still reads %s", async (_label, language, shown) => {
  using _page = openPage({}, ["en-US"]);
  const saved = Promise.withResolvers<typeof DEFAULT_CLIENT_SETTINGS | null>();
  using _desktop = stubGlobal("desktopBridge", {
    getClientSettings: () => saved.promise,
    setClientSettings: async () => undefined,
    getPreferredSystemLanguages: () => ["zh-CN"],
  });
  startI18n();
  let ready = false;
  const painted = whenLocaleReady().then(() => {
    ready = true;
    return getLocale();
  });
  await import("../i18n/translations/zh.json");
  expect(ready).toBe(false);
  saved.resolve(language === null ? null : { ...DEFAULT_CLIENT_SETTINGS, language });
  expect(await painted).toBe(shown);
});
