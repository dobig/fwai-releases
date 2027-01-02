import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { FwaiRelayApi, RelayClientSyncRequest, RelayMessagesSyncRequest } from "./relayApi.ts";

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
  ["fwaiPersonalAgent", "POST", "/v1/environment/agent/claim", "RelayEnvironmentAuth"],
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
  ["fwaiChat", "GET", "/v1/chat/preferences", "RelayDpopClientAuth"],
  ["fwaiChat", "PUT", "/v1/chat/preferences", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/conversations", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/conversations/:id", "RelayDpopClientAuth"],
  ["fwaiChat", "PUT", "/v1/chat/conversations/:id/hidden", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/conversations/:id/clear", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/conversations/dm", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/conversations/:id/messages", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/search", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/conversations/:id/messages", "RelayDpopClientAuth"],
  ["fwaiChat", "PATCH", "/v1/chat/conversations/:id/messages/:seq", "RelayDpopClientAuth"],
  ["fwaiChat", "DELETE", "/v1/chat/conversations/:id/messages/:seq", "RelayDpopClientAuth"],
  [
    "fwaiChat",
    "POST",
    "/v1/chat/conversations/:id/attachments",
    "RelayChatAttachmentBodyLimit,RelayDpopClientAuth",
  ],
  ["fwaiChat", "POST", "/v1/chat/conversations/:id/attachments/links", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/conversations/:id/read", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/delivered", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/contacts", "RelayDpopClientAuth"],
  ["fwaiChat", "DELETE", "/v1/chat/contacts/:userId", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/invites", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/invites/:token", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/invites/:token/accept", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/blocks", "RelayDpopClientAuth"],
  ["fwaiChat", "PUT", "/v1/chat/blocks/:userId", "RelayDpopClientAuth"],
  ["fwaiChat", "DELETE", "/v1/chat/blocks/:userId", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/conversations/group", "RelayDpopClientAuth"],
  ["fwaiChat", "PUT", "/v1/chat/conversations/:id/muted", "RelayDpopClientAuth"],
  ["fwaiChat", "PUT", "/v1/chat/conversations/:id/title", "RelayDpopClientAuth"],
  ["fwaiChat", "PUT", "/v1/chat/conversations/:id/members/:userId/role", "RelayDpopClientAuth"],
  ["fwaiChat", "DELETE", "/v1/chat/conversations/:id/members/:userId", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/conversations/:id/leave", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/conversations/:id/transfer", "RelayDpopClientAuth"],
  ["fwaiChat", "DELETE", "/v1/chat/conversations/:id", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/conversations/:id/links", "RelayDpopClientAuth"],
  ["fwaiChat", "DELETE", "/v1/chat/conversations/:id/links/:inviteId", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/invites/:token/join", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/conversations/:id/invitations", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/conversations/:id/invitations", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/invitations", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/invitations/:invitationId", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/invitations/:invitationId/accept", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/invitations/:invitationId/decline", "RelayDpopClientAuth"],
  ["fwaiChat", "DELETE", "/v1/chat/invitations/:invitationId", "RelayDpopClientAuth"],
  ["fwaiChat", "GET", "/v1/chat/contact-requests", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/contact-requests", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/contact-requests/:requestId/accept", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/contact-requests/:requestId/ignore", "RelayDpopClientAuth"],
  ["fwaiChat", "POST", "/v1/chat/contact-requests/:requestId/block", "RelayDpopClientAuth"],
  ["fwaiChat", "DELETE", "/v1/chat/contact-requests/:requestId", "RelayDpopClientAuth"],
  ["fwaiChatBots", "POST", "/v1/environment/chat-bots", "RelayEnvironmentAuth"],
  ["fwaiChatBots", "GET", "/v1/environment/chat-bots", "RelayEnvironmentAuth"],
  ["fwaiChatBots", "PUT", "/v1/environment/chat-bots/:botId/status", "RelayEnvironmentAuth"],
  ["fwaiChatBots", "PUT", "/v1/environment/chat-bot-presence", "RelayEnvironmentAuth"],
  [
    "fwaiChatBots",
    "POST",
    "/v1/environment/chat-bot-deliveries/:deliveryId/reply",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "POST",
    "/v1/environment/chat-bot-deliveries/:deliveryId/progress",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "POST",
    "/v1/environment/chat-bot-deliveries/:deliveryId/close",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "PUT",
    "/v1/environment/chat-bot-deliveries/:deliveryId/state",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "GET",
    "/v1/environment/chat-bot-deliveries/:deliveryId/history",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "POST",
    "/v1/environment/chat-bot-deliveries/:deliveryId/resolve",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "GET",
    "/v1/environment/chat-bot-deliveries/:deliveryId/group",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "POST",
    "/v1/environment/chat-bot-deliveries/:deliveryId/bots",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "GET",
    "/v1/environment/chat-bot-deliveries/:deliveryId/attachments/:attachmentId",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "POST",
    "/v1/environment/chat-bot-deliveries/:deliveryId/attachments",
    "RelayChatBotAttachmentBodyLimit,RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "PUT",
    "/v1/environment/chat-bots/:botId/schedules/:scheduleId",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "DELETE",
    "/v1/environment/chat-bots/:botId/schedules/:scheduleId",
    "RelayEnvironmentAuth",
  ],
  [
    "fwaiChatBots",
    "POST",
    "/v1/environment/chat-bots/:botId/schedules/:scheduleId/fire",
    "RelayEnvironmentAuth",
  ],
  ["fwaiChatBots", "GET", "/v1/chat/conversations/:id/bots", "RelayDpopClientAuth"],
  ["fwaiChatBots", "PUT", "/v1/chat/conversations/:id/bots/:botId", "RelayDpopClientAuth"],
  ["fwaiChatBots", "PUT", "/v1/chat/conversations/:id/bot-cap", "RelayDpopClientAuth"],
  ["fwaiChatBots", "DELETE", "/v1/chat/conversations/:id/bots/:botId", "RelayDpopClientAuth"],
  [
    "fwaiChatBots",
    "POST",
    "/v1/chat/conversations/:id/bot-deliveries/:deliveryId/cancel",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiChatBots",
    "POST",
    "/v1/chat/conversations/:id/bot-deliveries/:deliveryId/retry",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiChatBots",
    "POST",
    "/v1/chat/conversations/:id/bot-chains/:chainId/stop",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiChatBots",
    "PUT",
    "/v1/chat/conversations/:id/bots/:botId/schedules/:scheduleId",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiChatBots",
    "PUT",
    "/v1/chat/conversations/:id/bots/:botId/schedules/:scheduleId/confirmation",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiChatBots",
    "DELETE",
    "/v1/chat/conversations/:id/bots/:botId/schedules/:scheduleId",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiChatBotPermissions",
    "POST",
    "/v1/environment/chat-bot-deliveries/:deliveryId/permission-request",
    "RelayEnvironmentAuth",
  ],
  ["fwaiChatBotPermissions", "GET", "/v1/chat/bot-permission-requests", "RelayDpopClientAuth"],
  [
    "fwaiChatBotPermissions",
    "POST",
    "/v1/chat/conversations/:id/bot-permission-requests/:requestId/decision",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiChatBotPermissions",
    "POST",
    "/v1/chat/conversations/:id/bot-permission-requests/:requestId/cancel",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiChatBotPermissions",
    "PUT",
    "/v1/chat/conversations/:id/bots/:botId/permission-requests",
    "RelayDpopClientAuth",
  ],
  [
    "fwaiMessages",
    "POST",
    "/v1/environment/messages/sync",
    "RelayMessagesBodyLimit,RelayEnvironmentAuth",
  ],
  [
    "fwaiClientSync",
    "POST",
    "/v1/client/messages/sync",
    "RelayMessagesBodyLimit,RelayDpopClientAuth",
  ],
  ["fwaiFeatureGuides", "GET", "/v1/feature-guides", "RelayDpopClientAuth"],
  ["fwaiFeatureGuides", "PUT", "/v1/feature-guides/:guideId/:end", "RelayDpopClientAuth"],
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

describe("a sync request's reason", () => {
  // An older relay's request schemas: the same fields, without `reason`.
  const older = (schema: typeof RelayClientSyncRequest | typeof RelayMessagesSyncRequest) => {
    const { reason: _reason, ...fields } = schema.fields;
    return Schema.Struct(fields);
  };
  const client = { account: "a", send: [], have: [] };
  const environment = { account: "a", seq: 1, accepts: [], ack: [], send: [] };

  it("is optional, takes values this side does not know, and older relays ignore it", () => {
    for (const [schema, request] of [
      [RelayClientSyncRequest, client],
      [RelayMessagesSyncRequest, environment],
    ] as const) {
      // As the relay reads a body: JSON of unknown shape.
      const decode = Schema.decodeUnknownSync(schema as Schema.Codec<unknown>);
      const withReason: unknown = { ...request, reason: ["foreground", "from-a-later-build"] };
      expect(decode(request as unknown)).toEqual(request);
      expect(decode(withReason)).toEqual(withReason);
      expect(Schema.decodeUnknownSync(older(schema))(withReason)).toEqual(request);
    }
  });
});
