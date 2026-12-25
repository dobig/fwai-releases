import { describe, expect, it, vi } from "vite-plus/test";

import { resolveCloudPublicConfig } from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("rejects an insecure relay URL and keeps only the gateway origin", () => {
    expect(
      resolveCloudPublicConfig({
        fwai: { gatewayUrl: " https://gateway.example.test/v1/ ", clientId: "fwai-mobile" },
        relay: { url: "http://relay.example.test" },
      }),
    ).toEqual({
      fwai: {
        gatewayUrl: "https://gateway.example.test",
        clientId: "fwai-mobile",
        cloudUrl: null,
      },
      relay: {
        url: null,
      },
      observability: {
        tracesUrl: null,
        tracesDataset: null,
        tracesToken: null,
      },
    });
  });

  it("rejects an insecure gateway URL and defaults the client id", () => {
    expect(
      resolveCloudPublicConfig({ fwai: { gatewayUrl: "http://gateway.example.test" } }).fwai,
    ).toEqual({ gatewayUrl: null, clientId: "fwai", cloudUrl: null });
  });

  it("reads the cloud environment control plane's origin and rejects an insecure one", () => {
    expect(
      resolveCloudPublicConfig({ fwai: { cloudUrl: "https://cloud.example.test/x" } }).fwai
        .cloudUrl,
    ).toBe("https://cloud.example.test");
    expect(
      resolveCloudPublicConfig({ fwai: { cloudUrl: "http://cloud.example.test" } }).fwai.cloudUrl,
    ).toBeNull();
  });
});
