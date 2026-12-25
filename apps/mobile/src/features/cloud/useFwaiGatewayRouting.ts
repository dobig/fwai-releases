import { type FwaiGatewayClientOptions } from "@t3tools/client-runtime/fwai-gateway";
import { FetchHttpClient } from "effect/http";

import { fwaiAccountSession } from "./fwaiAccount";
import { resolveCloudPublicConfig } from "./publicConfig";

/** Null in builds where the app has no account sign-in (no gateway or relay configured). */
export function fwaiGatewayClientOptions(): FwaiGatewayClientOptions | null {
  const account = fwaiAccountSession;
  if (account === null) return null;
  const config = resolveCloudPublicConfig();
  if (!config.fwai.gatewayUrl) return null;
  return {
    gateway: { gatewayUrl: config.fwai.gatewayUrl, clientId: config.fwai.clientId },
    // The stored session may still be loading from secure storage.
    getAccessToken: async () => {
      await account.start();
      return account.getAccessToken();
    },
    refreshAccessToken: (staleToken) => account.refreshAccessToken(staleToken),
    httpClient: FetchHttpClient.layer,
  };
}
