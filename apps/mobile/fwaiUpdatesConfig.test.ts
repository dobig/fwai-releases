import { expect, it, vi } from "vite-plus/test";

import { fwaiUpdatesConfig } from "./fwaiUpdatesConfig.ts";

it.each(["preview", "production"] as const)("%s builds take signed updates", (variant) => {
  const updates = fwaiUpdatesConfig(variant, {}, true);
  expect(updates).toEqual({
    enabled: true,
    url: "https://ota.fwaii.com/manifest",
    requestHeaders: { "expo-channel-name": variant },
    codeSigningCertificate: "./certs/fwai-updates-root.pem",
    codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
    checkAutomatically: "ON_LOAD",
    fallbackToCacheTimeout: 0,
  });
});

it.each([
  ["development", {}, true],
  ["production", { T3CODE_FWAI_MOBILE_UPDATES: "off" }, true],
  ["preview", { T3CODE_FWAI_MOBILE_UPDATES: "OFF" }, true],
  ["preview", { T3CODE_FWAI_MOBILE_UPDATES: " off " }, true],
  ["production", {}, false],
] as const)("%s with %j and a root certificate %s has updates off", (variant, env, hasRoot) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const updates = fwaiUpdatesConfig(variant, env, hasRoot);
  expect(updates.enabled).toBe(false);
  expect(updates.url).toBeUndefined();
});
