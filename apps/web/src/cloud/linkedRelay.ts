import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";

import { resolveCloudPublicConfig } from "./publicConfig";

// fwai: staging and prod builds share one environment, so its link may belong to the other stage's relay.
export function isLinkedToConfiguredRelay(
  linkState: Pick<EnvironmentCloudLinkStateResult, "relayUrl">,
  configuredRelayUrl: string | null = resolveCloudPublicConfig().relayUrl,
) {
  if (!linkState.relayUrl || !configuredRelayUrl) return true;
  return new URL(linkState.relayUrl).origin === new URL(configuredRelayUrl).origin;
}
