import { FWAI_DEFAULT_GATEWAY_URL } from "@t3tools/shared/fwaiGateway";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function loadIn(window: object, devStack: string) {
  vi.resetModules();
  vi.stubEnv("VITE_T3CODE_FWAI_DEV_STACK", devStack);
  vi.stubEnv("VITE_T3CODE_FWAI_GATEWAY_URL", "https://api-staging.example.com");
  vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay-dev.example.com");
  vi.stubGlobal("window", window);
  return await import("./publicConfig.ts");
}

const resolveIn = async (window: object, devStack: string) =>
  (await loadIn(window, devStack)).resolveCloudPublicConfig();

const browserAt = (hostname: string) => ({
  location: { hostname, protocol: "http:", port: "5733", origin: `http://${hostname}:5733` },
});

describe("dev stack defaults in a web bundle", () => {
  it("apply in a browser and in the dev desktop window", async () => {
    expect(await resolveIn({}, "default")).toMatchObject({
      gatewayUrl: "https://api-staging.example.com",
      relayUrl: "https://relay-dev.example.com",
    });
    expect(
      await resolveIn({ desktopBridge: { isCustomFrontend: () => false } }, "default"),
    ).toMatchObject({ relayUrl: "https://relay-dev.example.com" });
  });

  it("give way to the installed desktop app when loaded as its custom frontend", async () => {
    const config = await resolveIn({ desktopBridge: { isCustomFrontend: () => true } }, "default");
    expect(config.gatewayUrl).toBe(FWAI_DEFAULT_GATEWAY_URL);
    expect(config.relayUrl).toBeNull();
  });

  it("keep URLs someone chose, even in a custom frontend", async () => {
    for (const devStack of ["chosen", ""]) {
      expect(
        await resolveIn({ desktopBridge: { isCustomFrontend: () => true } }, devStack),
      ).toMatchObject({ relayUrl: "https://relay-dev.example.com" });
    }
  });

  it("drop the gateway and relay for the account-free stage, whatever .env baked in", async () => {
    const config = await resolveIn(browserAt("127.0.0.1"), "none");
    expect(config.gatewayUrl).toBe(FWAI_DEFAULT_GATEWAY_URL);
    expect(config.relayUrl).toBeNull();
    expect((await loadIn(browserAt("127.0.0.1"), "none")).hasCloudPublicConfig()).toBe(false);
  });
});

describe("account features in the browser", () => {
  it("turn on for a dev stack on loopback", async () => {
    for (const devStack of ["default", "chosen"]) {
      for (const hostname of ["127.0.0.1", "localhost"]) {
        expect((await loadIn(browserAt(hostname), devStack)).hasCloudPublicConfig()).toBe(true);
      }
    }
  });

  it("stay off on loopback for builds the dev runner did not make, and on LAN addresses", async () => {
    expect((await loadIn(browserAt("127.0.0.1"), "")).hasCloudPublicConfig()).toBe(false);
    expect((await loadIn(browserAt("192.168.1.20"), "default")).hasCloudPublicConfig()).toBe(false);
  });
});
