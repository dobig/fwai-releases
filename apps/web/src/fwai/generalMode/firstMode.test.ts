import { ClientSettingsSchema } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
  getClientSettings,
  updateClientSettings,
} from "../../hooks/useSettings";
import { createMemoryStorage } from "../../lib/storage";
import { completeOnboarding } from "../../onboarding/firstRun";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { savedModeAtom } from "./professionalModeAtom";

const SETTINGS = "t3code:client-settings:v1";
const MODE = "fwai:mode:v1";
const SESSION = "fwai:account-session";
const LAST_PROJECT = "t3code:last-used-project:v1";

/** As the desktop app: the main process keeps the settings in a file. */
function desktopBridge(saved: string | undefined) {
  const json = Schema.fromJsonString(ClientSettingsSchema);
  let file = saved;
  return {
    getClientSettings: async () => (file === undefined ? null : Schema.decodeSync(json)(file)),
    setClientSettings: async (settings: typeof ClientSettingsSchema.Type) => {
      file = Schema.encodeSync(json)(settings);
    },
  };
}

function openApp(stored: Readonly<Record<string, string>>, desktop = false) {
  const localStorage = createMemoryStorage();
  for (const [key, value] of Object.entries(stored)) {
    if (!desktop || key !== SETTINGS) localStorage.setItem(key, value);
  }
  vi.stubGlobal("window", {
    localStorage,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    ...(desktop ? { desktopBridge: desktopBridge(stored[SETTINGS]) } : {}),
  });
  return localStorage;
}

/** The mode after a (re)start, with every value it had on the way there. */
async function start() {
  __resetClientSettingsPersistenceForTests();
  const seen: Array<boolean | null> = [];
  const stop = appAtomRegistry.subscribe(savedModeAtom, (mode) => seen.push(mode));
  await ensureClientSettingsHydrated();
  stop();
  const mode = appAtomRegistry.get(savedModeAtom);
  expect(seen.filter((value) => value !== null && value !== mode)).toEqual([]);
  return mode;
}

beforeEach(() => {
  // The test setup turns professional mode and English on; the app's own defaults are what counts here.
  Object.assign(DEFAULT_CLIENT_SETTINGS, { fwaiProfessionalMode: false, language: "system" });
});

afterEach(() => {
  __resetClientSettingsPersistenceForTests();
  Object.assign(DEFAULT_CLIENT_SETTINGS, { fwaiProfessionalMode: true, language: "en" });
  vi.unstubAllGlobals();
});

describe("the first mode", () => {
  it.each([
    { was: "never used", stored: {}, professional: false },
    {
      was: "used, settings saved before the modes",
      stored: { [SETTINGS]: "{}" },
      professional: true,
    },
    {
      was: "in general mode by choice, with traces of use",
      stored: {
        [SETTINGS]: '{"fwaiProfessionalMode":false}',
        [SESSION]: "{}",
        [LAST_PROJECT]: '"a"',
      },
      professional: false,
    },
    {
      was: "in professional mode by choice",
      stored: { [SETTINGS]: '{"fwaiProfessionalMode":true}' },
      professional: true,
    },
    { was: "signed out after a chat", stored: { [LAST_PROJECT]: '"a"' }, professional: true },
  ])("is professional: $professional when fwai was $was", async ({ stored, professional }) => {
    for (const desktop of [false, true]) {
      openApp(stored, desktop);
      expect(await start()).toBe(professional);
      expect(await start()).toBe(professional);
    }
  });

  it("counts a sign-in kept in the browser as earlier use", async () => {
    openApp({ [SESSION]: "{}" });
    expect(await start()).toBe(true);
  });

  it("stays general for a new user who signs in, opens a chat and restarts", async () => {
    const storage = openApp({});
    expect(await start()).toBe(false);
    storage.setItem(SESSION, "{}");
    storage.setItem(LAST_PROJECT, '"a"');
    expect(await start()).toBe(false);
    await completeOnboarding();
    expect(await start()).toBe(false);
  });

  it("keeps general mode when a tab without modes saves the settings", async () => {
    for (const stored of [{}, { [SETTINGS]: "{}" }]) {
      const storage = openApp(stored);
      await start();
      await updateClientSettings({ fwaiProfessionalMode: false });
      storage.setItem(SETTINGS, '{"wordWrap":false}');
      expect(await start()).toBe(false);
    }
    const storage = openApp({});
    expect(await start()).toBe(false);
    storage.setItem(SETTINGS, '{"wordWrap":false}');
    expect(await start()).toBe(false);
  });

  it("takes the saved mode over a stale known one, and keeps it", async () => {
    const storage = openApp({
      [MODE]: "professional",
      [SETTINGS]: '{"fwaiProfessionalMode":false}',
    });
    expect(await start()).toBe(false);
    storage.setItem(SETTINGS, "{}");
    expect(await start()).toBe(false);
  });

  it("follows the user's switch once made, not the first decision", async () => {
    openApp({ [SESSION]: "{}" });
    expect(await start()).toBe(true);
    await updateClientSettings({ wordWrap: false });
    expect(await start()).toBe(true);
    await updateClientSettings({ fwaiProfessionalMode: false });
    expect(await start()).toBe(false);
  });
});

describe("the first language", () => {
  it.each([
    { who: "a new user", stored: {}, language: "system" },
    { who: "an earlier user without settings", stored: { [LAST_PROJECT]: '"a"' }, language: "en" },
    { who: "settings from before the modes", stored: { [SETTINGS]: "{}" }, language: "en" },
    {
      who: "a new user who chose one",
      stored: { [SETTINGS]: '{"fwaiProfessionalMode":false,"language":"de"}' },
      language: "de",
    },
  ])("is $language for $who, and stays", async ({ stored, language }) => {
    for (const desktop of [false, true]) {
      openApp(stored, desktop);
      for (let launch = 0; launch < 2; launch += 1) {
        await start();
        expect(getClientSettings().language).toBe(language);
      }
      await updateClientSettings({ fwaiProfessionalMode: true });
      await start();
      expect(getClientSettings().language).toBe(language);
    }
  });

  it("reaches the desktop's menus before the user saves anything", async () => {
    for (const [stored, language] of [
      [{}, "system"],
      [{ [LAST_PROJECT]: '"a"' }, "en"],
    ] as const) {
      openApp(stored, true);
      await start();
      await vi.waitFor(async () =>
        expect(await window.desktopBridge?.getClientSettings()).toMatchObject({ language }),
      );
    }
  });

  it("does not undo a change made while the desktop still saves the first settings", async () => {
    openApp({}, true);
    const bridge = window.desktopBridge!;
    const save = bridge.setClientSettings;
    const slow = Promise.withResolvers<void>();
    let saves = 0;
    bridge.setClientSettings = async (settings) => {
      saves += 1;
      if (saves === 1) await slow.promise;
      await save(settings);
    };
    await start();
    const changed = updateClientSettings({ language: "de" });
    for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    expect(saves).toBe(1);
    slow.resolve();
    await changed;
    expect(await bridge.getClientSettings()).toMatchObject({ language: "de" });
    expect(saves).toBe(2);
  });
});
