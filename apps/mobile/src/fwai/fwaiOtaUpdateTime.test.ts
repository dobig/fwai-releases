import { expect, it } from "vite-plus/test";

import { fwaiOtaUpdateTimeLabel, type FwaiRunningUpdate } from "./fwaiOtaUpdateTime";

const createdAt = new Date("2026-12-17T08:30:00Z");
const otaLaunch: FwaiRunningUpdate = { isEnabled: true, isEmbeddedLaunch: false, createdAt };
const release = { dev: false, locale: "en-US" };

it("labels a running OTA update with its local publish date and time", () => {
  expect(fwaiOtaUpdateTimeLabel(otaLaunch, release)).toBe(
    new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" }).format(createdAt),
  );
  expect(fwaiOtaUpdateTimeLabel(otaLaunch, { dev: false, locale: "zh-CN" })).toMatch(
    /^2026年12月\d+日 /u,
  );
});

it("shows nothing on the embedded bundle", () => {
  expect(fwaiOtaUpdateTimeLabel({ ...otaLaunch, isEmbeddedLaunch: true }, release)).toBeNull();
});

it("shows nothing when updates are disabled, undated, or in development", () => {
  expect(fwaiOtaUpdateTimeLabel({ ...otaLaunch, isEnabled: false }, release)).toBeNull();
  expect(fwaiOtaUpdateTimeLabel({ ...otaLaunch, createdAt: null }, release)).toBeNull();
  expect(fwaiOtaUpdateTimeLabel(otaLaunch, { ...release, dev: true })).toBeNull();
});
