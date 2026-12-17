import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_FWAI_TRAY_PREFERENCES,
  decideOnLastWindowClosed,
  parseNameHasOwner,
} from "./trayDecision.ts";

const seen = { ...DEFAULT_FWAI_TRAY_PREFERENCES, closeNoticeShown: true };
const quits = { quitOnWindowClose: true, closeNoticeShown: false };

describe("decideOnLastWindowClosed", () => {
  it("stays in the tray by default and says so on the first close only", () => {
    expect(
      decideOnLastWindowClosed({
        preferences: DEFAULT_FWAI_TRAY_PREFERENCES,
        traySupport: "available",
      }),
    ).toEqual({ quit: false, showTray: true, notice: "in-tray" });
    expect(decideOnLastWindowClosed({ preferences: seen, traySupport: "available" })).toEqual({
      quit: false,
      showTray: true,
      notice: null,
    });
  });

  it("treats an undetectable tray as present", () => {
    expect(
      decideOnLastWindowClosed({
        preferences: DEFAULT_FWAI_TRAY_PREFERENCES,
        traySupport: "unknown",
      }),
    ).toEqual({ quit: false, showTray: true, notice: "in-tray" });
  });

  it("quits silently when the setting asks to and a tray exists", () => {
    expect(decideOnLastWindowClosed({ preferences: quits, traySupport: "available" })).toEqual({
      quit: true,
      showTray: false,
      notice: null,
    });
  });

  it("warns once on a desktop without a tray, then follows the setting", () => {
    expect(decideOnLastWindowClosed({ preferences: quits, traySupport: "unavailable" })).toEqual({
      quit: true,
      showTray: false,
      notice: "no-tray-quit",
    });
    expect(
      decideOnLastWindowClosed({
        preferences: DEFAULT_FWAI_TRAY_PREFERENCES,
        traySupport: "unavailable",
      }),
    ).toEqual({ quit: false, showTray: false, notice: "no-tray-running" });
    expect(decideOnLastWindowClosed({ preferences: seen, traySupport: "unavailable" })).toEqual({
      quit: false,
      showTray: false,
      notice: null,
    });
  });
});

describe("parseNameHasOwner", () => {
  it("reads gdbus and dbus-send replies", () => {
    expect(parseNameHasOwner("(true,)\n")).toBe(true);
    expect(parseNameHasOwner("(false,)\n")).toBe(false);
    expect(
      parseNameHasOwner("method return time=1 sender=org.freedesktop.DBus\n   boolean true\n"),
    ).toBe(true);
    expect(parseNameHasOwner("   boolean false\n")).toBe(false);
    expect(parseNameHasOwner("Error: no bus")).toBeNull();
  });
});
