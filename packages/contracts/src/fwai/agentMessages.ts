import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import {
  AGENT_REQUEST_BODY_MAX_LENGTH,
  AgentAccountId,
  AgentDecision,
  AgentDecisionRecord,
  AgentEnvironmentRecord,
  AgentExecution,
  AgentProposal,
  AgentRequest,
  AgentRequestId,
  AgentRequestStatus,
} from "./personalAgent.ts";
import { defineRelayMessageType } from "./relayMessages.ts";

// fwai: the personal agent on the message channel. The computer that handles a request is
// its record; the relay checks who may send what, carries the messages and keeps a copy for
// phones and the web. `agent.request` and `agent.command` carry no `from`, so every message of one
// request shares its id as key and keeps its order.

const WEEK_SECONDS = 7 * 24 * 60 * 60;

/** Fixed keys of the two per-computer messages. */
export const AGENT_REPORT_KEY = "report";
export const AGENT_ENVIRONMENT_KEY = "environment";
/** Open requests one sender may have with one recipient. */
export const AGENT_OPEN_REQUESTS_PER_PAIR = 20;
/** Lists in a report or an environment answer. */
const AGENT_LIST_MAX = 2_000;

/** A request id a computer makes up: `areq_` and a UUID, as the relay always made them. */
export const AgentNewRequestId = AgentRequestId.check(
  Schema.isPattern(/^areq_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u),
);

/** Which handover of a request a message belongs to; every handover adds one. */
export const AgentGeneration = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** Requester's or forwarding computer → relay: a new request. */
export const AgentAskBody = Schema.Struct({
  id: AgentNewRequestId,
  toAccountId: AgentAccountId,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(AGENT_REQUEST_BODY_MAX_LENGTH)),
  context: Schema.NullOr(Schema.String.check(Schema.isMaxLength(AGENT_REQUEST_BODY_MAX_LENGTH))),
  threadId: ThreadId,
  threadTitle: Schema.String.check(Schema.isMaxLength(512)),
  /** Set by the handling computer passing on a request it holds. */
  forwardedFrom: Schema.optionalKey(AgentRequestId),
  forwardedGeneration: Schema.optionalKey(AgentGeneration),
});
export type AgentAskBody = typeof AgentAskBody.Type;

export const AgentAskMessage = defineRelayMessageType({
  type: "agent.ask",
  body: AgentAskBody,
  latest: false,
  maxTtlSeconds: WEEK_SECONDS,
});

/** Relay → handling computer: the whole request as the relay holds it, sender and organization set. */
export const AgentRequestDeliveryBody = Schema.Struct({
  request: AgentRequest,
  generation: AgentGeneration,
  /** How many times the request went back to pending; part of every id its work uses. */
  resetCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * This computer held it on the old path and took it over as it was: an older version may have
   * run its approval already, under the request's plain ids.
   */
  fromOldPath: Schema.optionalKey(Schema.Literal(true)),
});
export type AgentRequestDeliveryBody = typeof AgentRequestDeliveryBody.Type;

export const AgentRequestMessage = defineRelayMessageType({
  type: "agent.request",
  body: AgentRequestDeliveryBody,
  latest: false,
  maxTtlSeconds: WEEK_SECONDS,
});

export const AgentCommand = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("decide"), decision: AgentDecision }),
  Schema.Struct({ kind: Schema.Literal("cancel") }),
]);
export type AgentCommand = typeof AgentCommand.Type;

/** Relay → handling computer: a decision or withdrawal made on a phone or the web. */
export const AgentCommandBody = Schema.Struct({
  commandId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  generation: AgentGeneration,
  command: AgentCommand,
  /** The account that made it, set by the relay. */
  by: AgentAccountId,
});
export type AgentCommandBody = typeof AgentCommandBody.Type;

export const AgentCommandMessage = defineRelayMessageType({
  type: "agent.command",
  body: AgentCommandBody,
  latest: false,
  maxTtlSeconds: WEEK_SECONDS,
});

/**
 * The fields of a request its handling computer changes, each its whole current value; a field
 * left out is cleared. A draft or approved text left out keeps the message small (`agentStateOf`).
 */
export const AgentStateFields = Schema.Struct({
  status: AgentRequestStatus,
  proposal: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        ...AgentProposal.fields,
        draft: Schema.optionalKey(AgentProposal.fields.draft),
      }),
    ),
  ),
  decision: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        ...AgentDecisionRecord.fields,
        text: Schema.optionalKey(AgentDecisionRecord.fields.text),
      }),
    ),
  ),
  execution: Schema.optionalKey(Schema.NullOr(AgentExecution)),
  reply: Schema.optionalKey(AgentRequest.fields.reply),
  forwardedTo: Schema.optionalKey(AgentRequest.fields.forwardedTo),
  updatedAt: AgentRequest.fields.updatedAt,
});
export type AgentStateFields = typeof AgentStateFields.Type;

/** Handling computer → relay: where the request stands. */
export const AgentStateBody = Schema.Struct({
  generation: AgentGeneration,
  state: AgentStateFields,
  /** The last command this computer concluded, so the relay stops showing it as waiting. */
  lastCommandId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  /** Why that command could not be carried out, for its owner. */
  commandError: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
});
export type AgentStateBody = typeof AgentStateBody.Type;

export const AgentStateMessage = defineRelayMessageType({
  type: "agent.state",
  body: AgentStateBody,
  latest: true,
});

/** Relay → requester's computer, once the request ended: the requester's view of it. */
export const AgentOutcomeBody = Schema.Struct({ request: AgentRequest });
export type AgentOutcomeBody = typeof AgentOutcomeBody.Type;

export const AgentOutcomeMessage = defineRelayMessageType({
  type: "agent.outcome",
  body: AgentOutcomeBody,
  latest: true,
});

/** Computer → relay: what it holds, so the relay sends what it misses. */
const AgentHeldList = Schema.Array(
  Schema.Struct({ id: AgentRequestId, generation: AgentGeneration }),
).check(Schema.isMaxLength(AGENT_LIST_MAX));

export const AgentReportBody = Schema.Struct({
  /** Open requests this computer handles. */
  handling: AgentHeldList,
  /** Requests this computer asked that have no final outcome here yet. */
  asked: Schema.Array(AgentRequestId).check(Schema.isMaxLength(AGENT_LIST_MAX)),
  /** The first report since this computer moved onto the channel. */
  firstOnChannel: Schema.optionalKey(Schema.Boolean),
});
export type AgentReportBody = typeof AgentReportBody.Type;

export const AgentReportMessage = defineRelayMessageType({
  type: "agent.report",
  body: AgentReportBody,
  latest: true,
});

/** Relay → computer: the account's agent computer, sent on each report and on every change. */
export const AgentEnvironmentBody = Schema.Struct({
  agent: Schema.NullOr(AgentEnvironmentRecord),
  /** In an answer to a report: open requests this computer asked. */
  asked: Schema.optionalKey(Schema.Array(AgentRequestId).check(Schema.isMaxLength(AGENT_LIST_MAX))),
  /**
   * In an answer to a report: requests it listed that the relay no longer has open on this
   * computer, ended or moved away; a row still on that generation stops and goes.
   */
  released: Schema.optionalKey(AgentHeldList),
});
export type AgentEnvironmentBody = typeof AgentEnvironmentBody.Type;

export const AgentEnvironmentMessage = defineRelayMessageType({
  type: "agent.environment",
  body: AgentEnvironmentBody,
  latest: true,
});
