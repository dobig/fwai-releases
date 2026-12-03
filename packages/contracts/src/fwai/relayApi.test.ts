import { describe, expect, it } from "vite-plus/test";

import { FwaiRelayApi } from "./relayApi.ts";

// Shipped clients call these paths; moving the endpoints between groups must never change them.
const expected = [
  ["fwaiThreadShares", "GET", "/v1/org-share-requests", "RelayClientAuth"],
  ["fwaiThreadShares", "POST", "/v1/org-share-requests/:id/approve", "RelayClientAuth"],
  ["fwaiThreadShares", "POST", "/v1/org-share-requests/:id/reject", "RelayClientAuth"],
  ["fwaiThreadShares", "GET", "/v1/thread-invites/:token", "RelayClientAuth"],
  ["fwaiThreadShares", "POST", "/v1/thread-invites/:token/accept", "RelayClientAuth"],
  ["fwaiThreadShares", "GET", "/v1/shared-threads", "RelayDpopClientAuth"],
  ["fwaiThreadShares", "PUT", "/v1/environment/thread-grants/:threadId", "RelayEnvironmentAuth"],
  ["fwaiThreadShares", "GET", "/v1/environment/thread-grants", "RelayEnvironmentAuth"],
  ["fwaiPersonalAgent", "GET", "/v1/agent", "RelayDpopClientAuth"],
  ["fwaiPersonalAgent", "DELETE", "/v1/agent", "RelayDpopClientAuth"],
  ["fwaiPersonalAgent", "PUT", "/v1/agent/blocks/:accountId", "RelayDpopClientAuth"],
  ["fwaiPersonalAgent", "DELETE", "/v1/agent/blocks/:accountId", "RelayDpopClientAuth"],
  ["fwaiPersonalAgent", "POST", "/v1/agent/availability", "RelayDpopClientAuth"],
  ["fwaiPersonalAgent", "GET", "/v1/agent-requests", "RelayDpopClientAuth"],
  ["fwaiPersonalAgent", "POST", "/v1/agent-requests/:id/decision", "RelayDpopClientAuth"],
  ["fwaiPersonalAgent", "POST", "/v1/agent-requests/:id/cancel", "RelayDpopClientAuth"],
  ["fwaiPersonalAgent", "PUT", "/v1/environment/agent", "RelayEnvironmentAuth"],
  ["fwaiPersonalAgent", "POST", "/v1/environment/agent-requests", "RelayEnvironmentAuth"],
  ["fwaiPersonalAgent", "GET", "/v1/environment/agent-colleagues", "RelayEnvironmentAuth"],
  ["fwaiPersonalAgent", "GET", "/v1/environment/agent-requests", "RelayEnvironmentAuth"],
  ["fwaiPersonalAgent", "GET", "/v1/environment/agent-requests/:id/prior", "RelayEnvironmentAuth"],
  [
    "fwaiPersonalAgent",
    "POST",
    "/v1/environment/agent-requests/:id/proposal",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiPersonalAgent",
    "POST",
    "/v1/environment/agent-requests/:id/rule-decision",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiPersonalAgent",
    "POST",
    "/v1/environment/agent-requests/:id/execution",
    "RelayEnvironmentAuth",
  ],
  ["fwaiVault", "GET", "/v1/environment/vault", "RelayEnvironmentAuth"],
  ["fwaiVault", "POST", "/v1/environment/vault/enrollment", "RelayEnvironmentAuth"],
  [
    "fwaiVault",
    "PUT",
    "/v1/environment/vault/environments/:environmentId/key",
    "RelayEnvironmentAuth",
  ],
  ["fwaiVault", "GET", "/v1/environment/vault/entries", "RelayEnvironmentAuth"],
  ["fwaiVault", "PUT", "/v1/environment/vault/entries/:entryId", "RelayEnvironmentAuth"],
  ["fwaiVault", "POST", "/v1/environment/vault/rotation", "RelayEnvironmentAuth"],
  ["fwaiVault", "DELETE", "/v1/environment/vault/enrollment", "RelayEnvironmentAuth"],
  ["fwaiVault", "DELETE", "/v1/environment/vault", "RelayEnvironmentAuth"],
  ["fwaiLinks", "POST", "/v1/environment/link-envelopes", "RelayEnvironmentAuth"],
  ["fwaiLinks", "POST", "/v1/environment/link-presence", "RelayEnvironmentAuth"],
  ["fwaiTunnels", "GET", "/v1/client/managed-tunnels/usage", "RelayClientAuth"],
];

describe("FwaiRelayApi", () => {
  it("keeps every endpoint's method, path and authentication", () => {
    const actual = Object.values(FwaiRelayApi.groups).flatMap((group) =>
      Object.values(group.endpoints).map((endpoint) => [
        group.identifier,
        endpoint.method,
        endpoint.path,
        [...endpoint.middlewares].map((middleware) => middleware.key.split("/").at(-1)).join(","),
      ]),
    );
    expect(actual).toEqual(expected);
  });
});
