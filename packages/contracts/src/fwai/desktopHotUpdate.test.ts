import { describe, expect, it } from "vite-plus/test";

import type { DesktopUpdateState } from "../ipc.ts";
import { type FwaiDesktopHotUpdateState, withFwaiDesktopHotUpdate } from "./desktopHotUpdate.ts";

const full = (patch: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
  enabled: true,
  status: "up-to-date",
  channel: "latest",
  currentVersion: "1.0.34",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  ...patch,
});

const hot = (status: FwaiDesktopHotUpdateState["status"]): FwaiDesktopHotUpdateState => ({
  enabled: true,
  status,
  running: { version: "1.0.34", commit: "aaaaaaa", createdAt: null, builtin: true },
  next: { version: "1.0.34", commit: "bbbbbbb", createdAt: "2026-12-25T00:00:00Z", builtin: false },
  downloadPercent: status === "downloading" ? 40 : null,
  rolledBack: null,
});

describe("withFwaiDesktopHotUpdate", () => {
  it("offers a hot update through the full update's states only while that offers nothing", () => {
    expect(withFwaiDesktopHotUpdate(full(), hot("ready"))).toMatchObject({
      status: "downloaded",
      downloadedVersion: "1.0.34",
    });
    expect(withFwaiDesktopHotUpdate(full(), hot("available")).status).toBe("available");
    expect(withFwaiDesktopHotUpdate(full(), hot("downloading"))).toMatchObject({
      status: "downloading",
      downloadPercent: 40,
    });
    // A downloaded or offered full update comes first.
    const downloaded = full({ status: "downloaded", downloadedVersion: "1.0.35" });
    expect(withFwaiDesktopHotUpdate(downloaded, hot("ready"))).toBe(downloaded);
    const offered = full({ status: "available", availableVersion: "1.0.35" });
    expect(withFwaiDesktopHotUpdate(offered, hot("ready"))).toBe(offered);
    expect(withFwaiDesktopHotUpdate(full(), { ...hot("ready"), enabled: false }).status).toBe(
      "up-to-date",
    );
  });

  it("lets a build without a full update feed check for hot updates", () => {
    const disabled = full({
      enabled: false,
      status: "disabled",
      message: "Automatic updates are not available because no update feed is configured.",
    });
    const idle = { ...hot("idle"), next: null };
    expect(withFwaiDesktopHotUpdate(disabled, idle)).toMatchObject({
      enabled: true,
      status: "idle",
      message: null,
    });
    expect(withFwaiDesktopHotUpdate(disabled, { ...idle, status: "checking" }).status).toBe(
      "checking",
    );
    // A failed check reads as one, not as a build that cannot update.
    expect(withFwaiDesktopHotUpdate(disabled, { ...idle, status: "error" })).toMatchObject({
      enabled: true,
      status: "error",
      errorContext: "check",
      message: null,
    });
    expect(withFwaiDesktopHotUpdate(disabled, hot("ready")).status).toBe("downloaded");
    // Hot updates off (policy, development): the full updater's own reason stays.
    expect(withFwaiDesktopHotUpdate(disabled, { ...idle, enabled: false })).toBe(disabled);
  });
});
