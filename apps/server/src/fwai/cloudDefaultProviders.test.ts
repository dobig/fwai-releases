import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("cloud container default providers", () => {
  it("omits default providers in an unrouted cloud container and synthesizes only routed ones when enabled", () => {
    expect(deriveProviderInstanceConfigMap(settingsWith({}), { cloud: true })).toEqual({});

    const customAcp = ProviderInstanceId.make("acpRegistry_opencode");
    const byomCloud = deriveProviderInstanceConfigMap(
      settingsWith({
        providerInstances: {
          [customAcp]: { driver: ProviderDriverKind.make("acpRegistry"), enabled: true },
        },
      }),
      { cloud: true },
    );
    expect(Object.keys(byomCloud)).toEqual([customAcp]);

    const routedCloud = deriveProviderInstanceConfigMap(
      settingsWith({ fwaiGatewayEnabled: true }),
      { cloud: true },
    );
    expect(Object.keys(routedCloud).toSorted()).toEqual(["claudeAgent", "codex"]);

    const claudeOnlyCloud = deriveProviderInstanceConfigMap(
      settingsWith({ fwaiGatewayEnabled: true, fwaiGatewayCodex: false }),
      { cloud: true },
    );
    expect(Object.keys(claudeOnlyCloud)).toEqual(["claudeAgent"]);
  });
});
