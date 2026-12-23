import {
  EMPTY_FWAI_CLIENT_PREFERENCES_PUSH,
  EnvironmentId,
  type FwaiClientPreferencesPush,
  type FwaiClientPreferencesReport,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createFwaiClientPreferencesReporter,
  fwaiAdoptedAfterOwnWrite,
  fwaiClientPreferencesToAdopt,
  fwaiNewestTimedDefault,
} from "./clientPreferences.ts";

const T1 = "2026-12-20T10:00:00.000Z";
const T2 = "2026-12-20T10:00:01.000Z";
const T3 = "2026-12-20T10:00:02.000Z";

const push = (patch: Partial<FwaiClientPreferencesPush>): FwaiClientPreferencesPush => ({
  ...EMPTY_FWAI_CLIENT_PREFERENCES_PUSH,
  ...patch,
});

const web = ["clientSettings", "webPreferences"] as const;

describe("fwaiClientPreferencesToAdopt", () => {
  it("adopts a push once per time, so a local change afterwards is not overwritten", () => {
    const pushes = [push({ clientSettings: { wordWrap: { value: true, setAt: T1 } } })];
    const first = fwaiClientPreferencesToAdopt({ pushes, blocks: web, adopted: {} });
    expect(first).toEqual({
      values: { clientSettings: { wordWrap: true } },
      adopted: { "clientSettings/wordWrap": T1 },
    });
    // The user turned word wrap off locally; the same push arriving again changes nothing.
    expect(fwaiClientPreferencesToAdopt({ pushes, blocks: web, adopted: first!.adopted })).toBe(
      null,
    );
    // A newer push of the same key applies again, even with the same value.
    const again = [push({ clientSettings: { wordWrap: { value: true, setAt: T2 } } })];
    expect(
      fwaiClientPreferencesToAdopt({ pushes: again, blocks: web, adopted: first!.adopted })?.values,
    ).toEqual({ clientSettings: { wordWrap: true } });
  });

  it("catches up on every push missed while disconnected, leaving keys adopted earlier alone", () => {
    const adopted = { "clientSettings/wordWrap": T1 };
    // Pushed before the client went away, then two pushes while it was away.
    const pushes = [
      push({
        clientSettings: {
          wordWrap: { value: true, setAt: T1 },
          timestampFormat: { value: "24-hour", setAt: T2 },
        },
        webPreferences: { "t3code:typography-advanced": { value: true, setAt: T3 } },
        mobilePreferences: { themeMode: { value: "dark", setAt: T3 } },
      }),
    ];
    expect(fwaiClientPreferencesToAdopt({ pushes, blocks: web, adopted })).toEqual({
      values: {
        clientSettings: { timestampFormat: "24-hour" },
        webPreferences: { "t3code:typography-advanced": true },
      },
      adopted: {
        "clientSettings/wordWrap": T1,
        "clientSettings/timestampFormat": T2,
        "webPreferences/t3code:typography-advanced": T3,
      },
    });
  });

  it("takes each key's newest push across environments and skips values it cannot take", () => {
    const pushes = [
      push({ clientSettings: { wordWrap: { value: false, setAt: T2 } } }),
      undefined,
      push({
        clientSettings: {
          wordWrap: { value: true, setAt: T1 },
          confirmQuit: { value: "sometimes", setAt: T3 },
        },
      }),
    ];
    expect(fwaiClientPreferencesToAdopt({ pushes, blocks: web, adopted: {} })).toEqual({
      values: { clientSettings: { wordWrap: false } },
      adopted: { "clientSettings/wordWrap": T2, "clientSettings/confirmQuit": T3 },
    });
  });
});

describe("fwaiNewestTimedDefault", () => {
  it("picks the newest set not adopted yet", () => {
    const sets = [
      { value: "ocean", setAt: T1 },
      { value: "", setAt: "" },
      { value: "ember", setAt: T2 },
    ];
    expect(fwaiNewestTimedDefault(sets, undefined)).toEqual({ value: "ember", setAt: T2 });
    expect(fwaiNewestTimedDefault(sets, T2)).toBe(null);
  });
});

describe("createFwaiClientPreferencesReporter", () => {
  const a = EnvironmentId.make("env-a");
  const b = EnvironmentId.make("env-b");
  const report: FwaiClientPreferencesReport = { clientId: "c1", kind: "web", name: "Chrome" };

  it("reports on each connection and change, and retries what failed", async () => {
    const calls: Array<string> = [];
    let fail = false;
    const reporter = createFwaiClientPreferencesReporter(async (environmentId, sent) => {
      calls.push(`${environmentId}:${sent.name}`);
      return !fail;
    });
    reporter(new Set([a]), report);
    reporter(new Set([a]), report);
    expect(calls).toEqual(["env-a:Chrome"]);

    // A reconnect is a new connection: the server dropped the old report with it.
    reporter(new Set(), report);
    reporter(new Set([a, b]), report);
    expect(calls).toEqual(["env-a:Chrome", "env-a:Chrome", "env-b:Chrome"]);

    fail = true;
    reporter(new Set([a]), { ...report, name: "Firefox" });
    await Promise.resolve();
    fail = false;
    reporter(new Set([a]), { ...report, name: "Firefox" });
    expect(calls.slice(3)).toEqual(["env-a:Firefox", "env-a:Firefox"]);
  });
});

describe("fwaiAdoptedAfterOwnWrite", () => {
  it("marks a key set by the client adopted up to its newest push, so the push does not replay", () => {
    const pushes = [
      push({ clientSettings: { theme: { value: "dark", setAt: T1 } } }),
      push({ clientSettings: { theme: { value: "light", setAt: T2 } } }),
    ];
    const adopted = fwaiAdoptedAfterOwnWrite({
      pushes,
      keys: ["clientSettings/theme", "webPreferences/never-pushed"],
      adopted: { other: T3 },
    });
    expect(adopted).toEqual({ other: T3, "clientSettings/theme": T2 });
    expect(
      fwaiClientPreferencesToAdopt({ pushes, blocks: ["clientSettings"], adopted: adopted! }),
    ).toBe(null);
    expect(
      fwaiAdoptedAfterOwnWrite({ pushes, keys: ["clientSettings/theme"], adopted: adopted! }),
    ).toBe(null);
  });
});
