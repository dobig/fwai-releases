import { secretRequestSources } from "@t3tools/client-runtime/secret-request";
import { SecretProviderId, SecretProviderKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

// SecretRequestCard reads its sources this way, without checking the secret_providers flag.
it("a fwai server's secret card offers no secret provider source", () => {
  const providers = {
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label: "Personal",
      config: { account: "my" },
    },
  };
  // What a fwai server reports (apps/server/src/fwai/secretProvidersOff.ts), with a 1Password
  // entry still in its settings.json.
  const config = {
    secretRequestReferences: false,
    featureFlags: { secretProviders: false, tanstackSource: false },
    settings: { secretProviders: providers },
  };
  expect(secretRequestSources(config, config.settings.secretProviders)).toEqual([]);
});
