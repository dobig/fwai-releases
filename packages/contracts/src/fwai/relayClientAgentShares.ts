import * as Schema from "effect/Schema";

import { AgentAccountId, AgentDecision, AgentRequestId } from "./personalAgent.ts";
import { RelayAgentRequestsResponse, RelayAgentStateResponse } from "./relayAgent.ts";
import { defineRelayClientTopic, RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } from "./relayClientSync.ts";
import { defineRelayMessageType } from "./relayMessages.ts";
import { RelaySharedThreadsResponse } from "./relayShares.ts";

// fwai: threads shared with the account and its personal agent on the clients' message channel.
// Both topics are account-wide, so their one key is empty; the old endpoints stay for
// relays without the entry.

export const RELAY_CLIENT_ACCOUNT_KEY = "";

/** What `GET /v1/shared-threads` lists. Only a full list removes a shared environment. */
export const RelayClientSharesTopic = defineRelayClientTopic({
  topic: "shares",
  kind: "whole",
  neverGone: true,
  body: RelaySharedThreadsResponse,
});

/** What `GET /v1/agent/requests` and `GET /v1/agent` answer, in one value. */
export const RelayClientAgentTopic = defineRelayClientTopic({
  topic: "agent",
  kind: "whole",
  neverGone: true,
  body: Schema.Struct({
    ...RelayAgentRequestsResponse.fields,
    ...RelayAgentStateResponse.fields,
  }),
});
export type RelayClientAgentValue = typeof RelayClientAgentTopic.body.Type;

const online = { latest: false, maxTtlSeconds: RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } as const;

export const RelayClientAgentDecide = defineRelayMessageType({
  type: "agent.decide",
  ...online,
  body: Schema.Struct({ requestId: AgentRequestId, decision: AgentDecision }),
});

export const RelayClientAgentCancel = defineRelayMessageType({
  type: "agent.cancel",
  ...online,
  body: Schema.Struct({ requestId: AgentRequestId }),
});

export const RelayClientAgentBlock = defineRelayMessageType({
  type: "agent.block",
  ...online,
  body: Schema.Struct({ accountId: AgentAccountId, blocked: Schema.Boolean }),
});

export const RelayClientAgentDisable = defineRelayMessageType({
  type: "agent.disable",
  ...online,
  body: Schema.Struct({}),
});

/** A refusal's `data`: the relay's own sentence, never user content. */
export const RelayClientRefusalReason = Schema.Struct({ message: Schema.String });

/** One key per request, per blocked account and for the agent itself: each keeps its order. */
export const relayClientAgentKeys = {
  request: (requestId: string) => `agent-request:${requestId}`,
  block: (accountId: string) => `agent-block:${accountId}`,
  agent: "agent",
} as const;
