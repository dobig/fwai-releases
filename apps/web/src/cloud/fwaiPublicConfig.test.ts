import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("fwai cloud public config", () => {
  // Upstream falls back to a desktop build's Clerk connectConfig; fwai accounts come from the gateway.
  it("ignores a desktop build's Connect config", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "");
    vi.stubGlobal("window", {
      desktopBridge: {
        connectConfig: {
          clerkPublishableKey: `pk_live_${btoa("clerk.example.com$")}`,
          clerkJwtTemplate: "desktop",
          relayUrl: "https://relay.example.com",
        },
      },
    });
    expect(resolveCloudPublicConfig().relayUrl).toBeNull();
    expect(hasCloudPublicConfig()).toBe(false);
  });
});
