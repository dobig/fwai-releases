import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import {
  AGENT_REPLY_MAX_LENGTH,
  AGENT_REQUEST_BODY_MAX_LENGTH,
  AgentAccountId,
  AgentDecision,
  AgentEnvelopeKind,
  AgentEnvironmentRecord,
  AgentExecution,
  AgentProposal,
  AgentProposedAction,
  AgentRequest,
} from "./personalAgent.ts";
import { RelayLinkEnvelopeId } from "./relayLinks.ts";

// fwai: personal agent (#22). The relay holds every request in the recipient's inbox, sets the
// sender from the environment link, checks one organization, and posts small envelopes to the
// environments involved. Decisions come from any client, so they work while the agent is offline.
export const RELAY_AGENT_ENVELOPE_ROUTE = "/api/agent/envelope";

export const RelayAgentEnableRequest = Schema.Struct({
  enabled: Schema.Boolean,
  /** The agent thread on this environment; required when enabling and with `setupFailed`. */
  threadId: Schema.optional(ThreadId),
  /**
   * With `enabled: false`: the environment gives back the claim it made for `threadId`, and
   * nothing else. Any other turning off is the owner's, and ends automatic turn-on for the account.
   */
  setupFailed: Schema.optional(Schema.Boolean),
});
export type RelayAgentEnableRequest = typeof RelayAgentEnableRequest.Type;

/**
 * The automatic turn-on, its own endpoint so that a relay without it refuses instead of
 * replacing another environment.
 */
export const RelayAgentClaimRequest = Schema.Struct({ threadId: ThreadId });
export type RelayAgentClaimRequest = typeof RelayAgentClaimRequest.Type;

export const RelayAgentClaimResponse = Schema.Struct({
  /** This call made the environment the agent environment. */
  claimed: Schema.Boolean,
  /** Who has the agent now; null once its owner turned it off. */
  agent: Schema.NullOr(AgentEnvironmentRecord),
});
export type RelayAgentClaimResponse = typeof RelayAgentClaimResponse.Type;

export const RelayAgentRecordResponse = Schema.Struct({
  agent: Schema.NullOr(AgentEnvironmentRecord),
});
export type RelayAgentRecordResponse = typeof RelayAgentRecordResponse.Type;

export const RelayAgentCreateRequest = Schema.Struct({
  toAccountId: AgentAccountId,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(AGENT_REQUEST_BODY_MAX_LENGTH)),
  context: Schema.optional(Schema.String.check(Schema.isMaxLength(AGENT_REQUEST_BODY_MAX_LENGTH))),
  threadId: ThreadId,
  threadTitle: Schema.String.check(Schema.isMaxLength(512)),
});
export type RelayAgentCreateRequest = typeof RelayAgentCreateRequest.Type;

export const RelayAgentCreateOutcome = Schema.Literals([
  "created",
  /** No fwai account has that id; not the same as one in another organization. */
  "unknown_account",
  "not_authorized",
  "no_agent",
  "blocked",
  "rate_limited",
]);
export type RelayAgentCreateOutcome = typeof RelayAgentCreateOutcome.Type;

export const RelayAgentCreateResponse = Schema.Struct({
  outcome: RelayAgentCreateOutcome,
  request: Schema.optional(AgentRequest),
});
export type RelayAgentCreateResponse = typeof RelayAgentCreateResponse.Type;

/** A colleague whose agent the environment's owner can ask now. */
export const RelayAgentColleague = Schema.Struct({
  accountId: AgentAccountId,
  /** Null for an account the relay has not seen since the gateway started sending usernames. */
  username: Schema.NullOr(Schema.String),
});
export type RelayAgentColleague = typeof RelayAgentColleague.Type;

export const RelayAgentColleaguesResponse = Schema.Struct({
  colleagues: Schema.Array(RelayAgentColleague),
});
export type RelayAgentColleaguesResponse = typeof RelayAgentColleaguesResponse.Type;

/** What an environment reads on start and after each envelope. */
export const RelayAgentSyncResponse = Schema.Struct({
  agent: Schema.NullOr(AgentEnvironmentRecord),
  /** Open requests to this account, when this environment is its agent environment. */
  inbox: Schema.Array(AgentRequest),
  /** Requests sent from this environment's threads, recently changed. */
  outbox: Schema.Array(AgentRequest),
});
export type RelayAgentSyncResponse = typeof RelayAgentSyncResponse.Type;

/** A request's earlier, settled requests from the same sender to the same owner, newest first. */
export const RelayAgentPriorRequestsResponse = Schema.Struct({
  requests: Schema.Array(AgentRequest),
});
export type RelayAgentPriorRequestsResponse = typeof RelayAgentPriorRequestsResponse.Type;

export const RelayAgentProposalRequest = Schema.Struct({ proposal: AgentProposal });
export type RelayAgentProposalRequest = typeof RelayAgentProposalRequest.Type;

/**
 * The agent environment approves for its owner what the owner's grants set to auto (#45). Only
 * acceptance, never a forward: forwarding always waits for the owner.
 */
export const RelayAgentRuleDecisionRequest = Schema.Struct({
  action: AgentProposedAction,
  text: Schema.String.check(Schema.isMaxLength(AGENT_REPLY_MAX_LENGTH)),
});
export type RelayAgentRuleDecisionRequest = typeof RelayAgentRuleDecisionRequest.Type;

export const RelayAgentExecutionRequest = Schema.Struct({
  state: AgentExecution.fields.state,
  detail: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  result: Schema.optional(Schema.String.check(Schema.isMaxLength(AGENT_REPLY_MAX_LENGTH))),
  /** Done with nothing left to report: reply with the text the owner approved on the card. */
  replyWithApprovedText: Schema.optional(Schema.Boolean),
});
export type RelayAgentExecutionRequest = typeof RelayAgentExecutionRequest.Type;

export const RelayAgentRequestResponse = Schema.Struct({ request: AgentRequest });

/** Wrapped so the HTTP client takes the decision union as one payload type. */
export const RelayAgentDecisionRequest = Schema.Struct({ decision: AgentDecision });
export type RelayAgentDecisionRequest = typeof RelayAgentDecisionRequest.Type;
export type RelayAgentRequestResponse = typeof RelayAgentRequestResponse.Type;

export const RelayAgentStateResponse = Schema.Struct({
  agent: Schema.NullOr(AgentEnvironmentRecord),
  blocked: Schema.Array(AgentAccountId),
  /**
   * The owner once turned the agent off by hand; it stays true after they turn it on again. A relay
   * older than this field leaves it out, which is "not known", never "no".
   */
  turnedOff: Schema.optionalKey(Schema.Boolean),
});
export type RelayAgentStateResponse = typeof RelayAgentStateResponse.Type;

export const RelayAgentAvailabilityRequest = Schema.Struct({
  accountIds: Schema.Array(AgentAccountId).check(Schema.isMaxLength(500)),
});
export const RelayAgentAvailabilityResponse = Schema.Struct({
  /** Colleagues in the caller's organization who have an agent and do not block the caller. */
  available: Schema.Array(AgentAccountId),
});
export type RelayAgentAvailabilityResponse = typeof RelayAgentAvailabilityResponse.Type;

export const RelayAgentRequestsResponse = Schema.Struct({
  inbox: Schema.Array(AgentRequest),
  outbox: Schema.Array(AgentRequest),
});
export type RelayAgentRequestsResponse = typeof RelayAgentRequestsResponse.Type;

export class RelayAgentRequestError extends Schema.TaggedError<RelayAgentRequestError>()(
  "RelayAgentRequestError",
  {
    code: Schema.Literals([
      "agent_request_not_found",
      "agent_request_conflict",
      "agent_not_authorized",
    ]),
    message: Schema.String,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 409 },
) {}

/** What an environment receives at `RELAY_AGENT_ENVELOPE_ROUTE`. */
export const RelayAgentDelivery = Schema.Struct({
  id: RelayLinkEnvelopeId,
  kind: AgentEnvelopeKind,
  targetEnvironmentId: EnvironmentId,
  request: AgentRequest,
  receivedAt: TrimmedNonEmptyString,
});
export type RelayAgentDelivery = typeof RelayAgentDelivery.Type;

/** Push channel hint: re-read `GET /v1/agent-requests`. */
export const RelayAgentRequestsChangedEvent = Schema.Struct({
  type: Schema.Literal("agent-requests-changed"),
});
export type RelayAgentRequestsChangedEvent = typeof RelayAgentRequestsChangedEvent.Type;
