// fwai: how a personal agent request changes, as pure functions. The relay runs them
// for requests on the old path; the handling computer runs them for requests on the message
// channel, where it is the record.
import {
  AGENT_REQUEST_TTL_MS,
  agentActionNeedsEnvironment,
  agentRequestAwaitsOwner,
  agentRequestOnlyAllowed,
  flagSuspicious,
  type AgentDecision,
  type AgentExecution,
  type AgentProposal,
  type AgentProposedAction,
  type AgentRequest,
} from "@t3tools/contracts";
import type { AgentStateFields } from "@t3tools/contracts/fwai/relayApi";
import * as DateTime from "effect/DateTime";

export interface AgentRuleRefusal {
  readonly code: "conflict" | "not_found" | "not_authorized";
  readonly message: string;
}

export type AgentRuleResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly refusal: AgentRuleRefusal };

const ok = <A>(value: A): AgentRuleResult<A> => ({ ok: true, value });
const conflict = <A>(message: string): AgentRuleResult<A> => ({
  ok: false,
  refusal: { code: "conflict", message },
});

/** ISO time `ms` after `at`. */
export const isoPlus = (at: string, ms: number) =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(at), { milliseconds: ms }));

/** `at`, or the first moment after `previous` when that is not later. */
export const laterThan = (previous: string, at: string) =>
  at > previous ? at : isoPlus(previous, 1);

/** When it ends undecided: seven days from the question, or from the owner's consent. */
export const agentRequestDeadline = (request: AgentRequest): string =>
  agentRequestOnlyAllowed(request)
    ? isoPlus(request.decision!.at, AGENT_REQUEST_TTL_MS)
    : request.expiresAt;

/** An allowed request whose agent is gone: the owner's to answer, or another computer's to take. */
export function returnAllowedRule(
  request: AgentRequest,
  at: string,
): AgentRuleResult<AgentRequest> {
  if (!agentRequestOnlyAllowed(request)) return conflict("The agent is past the consent.");
  return ok({
    ...request,
    status: "pending",
    proposal: null,
    decision: null,
    execution: null,
    updatedAt: at,
    expiresAt: isoPlus(at, AGENT_REQUEST_TTL_MS),
  });
}

export function proposeRule(
  request: AgentRequest,
  proposal: AgentProposal,
  at: string,
): AgentRuleResult<AgentRequest> {
  const reproposal =
    request.status === "accepted" &&
    (request.execution?.state === "done" || request.execution?.state === "failed");
  if (request.status !== "pending" && !reproposal) {
    return conflict(`The request is ${request.status}; nothing to propose.`);
  }
  return ok({
    ...request,
    proposal: {
      ...proposal,
      suspicious: flagSuspicious(request.body, proposal.suspicious),
      // This clock wrote `execution`, not the one of the computer that proposes.
      proposedAt: request.execution === null ? at : laterThan(request.execution.updatedAt, at),
    },
    updatedAt: at,
  });
}

export interface AgentExecutionReport {
  readonly state: AgentExecution["state"];
  readonly detail?: string | undefined;
  readonly result?: string | undefined;
  /** Done with nothing left to report: reply with the text the owner approved. */
  readonly replyWithApprovedText?: boolean | undefined;
}

export function reportExecutionRule(
  request: AgentRequest,
  report: AgentExecutionReport,
  at: string,
): AgentRuleResult<AgentRequest> {
  if (request.status !== "accepted" || request.execution === null) {
    return conflict("Only an accepted action runs.");
  }
  const execution: AgentExecution = {
    state: report.state,
    detail: report.detail ?? null,
    result: report.result ?? request.execution.result,
    updatedAt: at,
  };
  const approvedText = request.decision?.text.trim() ?? "";
  if (report.state === "done" && report.replyWithApprovedText === true && approvedText !== "") {
    return ok({
      ...request,
      status: "replied",
      execution,
      reply: { text: approvedText, at },
      updatedAt: at,
    });
  }
  return ok({ ...request, execution, updatedAt: at });
}

/** What a decision does: change the request, or pass it on to someone else. */
export type AgentDecisionOutcome =
  | { readonly kind: "updated"; readonly request: AgentRequest }
  | { readonly kind: "forward"; readonly toAccountId: string; readonly text: string };

export function decideRule(
  request: AgentRequest,
  decision: AgentDecision,
  by: string,
  at: string,
): AgentRuleResult<AgentDecisionOutcome> {
  if (
    !agentRequestAwaitsOwner(request) &&
    !(decision.decision === "reject" && agentRequestOnlyAllowed(request))
  ) {
    return conflict(`The request is ${request.status}.`);
  }
  if (decision.decision === "forward") {
    return ok({ kind: "forward", toAccountId: decision.toAccountId, text: decision.text });
  }
  if (decision.decision === "accept" && decision.action.kind === "forward") {
    return ok({ kind: "forward", toAccountId: decision.action.toAccountId, text: decision.text });
  }
  if (
    decision.decision === "reject" ||
    (decision.decision === "accept" && decision.action.kind === "decline")
  ) {
    const reason =
      decision.decision === "reject" ? (decision.reason ?? null) : decision.text || null;
    return ok({
      kind: "updated",
      request: {
        ...request,
        status: "rejected",
        decision: { by, at, action: { kind: "decline" }, text: "", reason },
        updatedAt: at,
      },
    });
  }
  const record = { by, at, action: decision.action, text: decision.text, reason: null };
  if (!agentActionNeedsEnvironment(decision.action)) {
    if (decision.text.trim() === "") return conflict("An answer needs text.");
    return ok({
      kind: "updated",
      request: {
        ...request,
        status: "replied",
        decision: record,
        reply: { text: decision.text, at },
        updatedAt: at,
      },
    });
  }
  // Access granted is not work: the request may still go on to an action.
  if (request.status !== "pending" && request.decision?.action.kind !== "grant_access") {
    return conflict("After the work ran, only an answer, a forward or a rejection is left.");
  }
  return ok({
    kind: "updated",
    request: {
      ...request,
      status: "accepted",
      decision: record,
      execution: { state: "pending", detail: null, result: null, updatedAt: at },
      updatedAt: at,
    },
  });
}

/** The owner's grants accept what they set to auto; never a forward or a suspicious request. */
export function decideByRulesRule(
  request: AgentRequest,
  decision: { readonly action: AgentProposedAction; readonly text: string },
  by: string,
  at: string,
): AgentRuleResult<AgentDecisionOutcome> {
  if (decision.action.kind === "forward") return conflict("Forwarding always waits for the owner.");
  if (flagSuspicious(request.body, request.proposal?.suspicious ?? []).length > 0) {
    return conflict("A suspicious request always waits for the owner.");
  }
  return decideRule(
    request,
    { decision: "accept", action: decision.action, text: decision.text },
    by,
    at,
  );
}

export function cancelRule(request: AgentRequest, at: string): AgentRuleResult<AgentRequest> {
  if (request.status !== "pending" && !agentRequestOnlyAllowed(request)) {
    return conflict(`The request is ${request.status}.`);
  }
  return ok({ ...request, status: "cancelled", updatedAt: at });
}

/** A request past its deadline that nobody works on. */
export function expireRule(request: AgentRequest, at: string): AgentRuleResult<AgentRequest> {
  if (request.status !== "pending" && !agentRequestOnlyAllowed(request)) {
    return conflict(`The request is ${request.status}.`);
  }
  return ok({ ...request, status: "expired", updatedAt: at });
}

/** The new request a forward makes: the owner's approved text, never the requester's. */
export function forwardedRequest(
  original: AgentRequest,
  input: { readonly id: AgentRequest["id"]; readonly toAccountId: string; readonly text: string },
  at: string,
): AgentRequest {
  return {
    id: input.id,
    organizationId: original.organizationId,
    from: original.from,
    toAccountId: input.toAccountId,
    body: input.text,
    context: null,
    status: "pending",
    proposal: null,
    decision: null,
    execution: null,
    reply: null,
    forwardedFrom: original.id,
    forwardedTo: null,
    createdAt: at,
    updatedAt: at,
    expiresAt: isoPlus(at, AGENT_REQUEST_TTL_MS),
  };
}

/** The forwarded request as it closes toward its requester. */
export function forwardedOriginal(
  original: AgentRequest,
  input: {
    readonly forwardedTo: AgentRequest["id"];
    readonly by: string;
    readonly toAccountId: string;
    readonly text: string;
  },
  at: string,
): AgentRequest {
  return {
    ...original,
    status: "forwarded",
    forwardedTo: input.forwardedTo,
    decision: {
      by: input.by,
      at,
      action: { kind: "forward", toAccountId: input.toAccountId },
      text: input.text,
      reason: null,
    },
    updatedAt: at,
  };
}

/**
 * Where a request stands, small enough for one message: no work output; while the owner decides,
 * the draft but not the earlier approved text or task; once decided, no draft; once replied, no
 * approved text.
 */
export function agentStateOf(request: AgentRequest): AgentStateFields {
  const awaits = agentRequestAwaitsOwner(request);
  const decided = request.decision !== null;
  const proposal =
    request.proposal === null
      ? null
      : awaits || !decided
        ? request.proposal
        : (({ draft: _draft, ...rest }) => rest)(request.proposal);
  const decision =
    request.decision === null
      ? null
      : awaits || request.reply !== null
        ? (({ text: _text, ...rest }) => ({
            ...rest,
            action: withoutTask(rest.action),
          }))(request.decision)
        : request.decision;
  return {
    status: request.status,
    proposal,
    decision,
    execution: request.execution === null ? null : { ...request.execution, result: null },
    reply: request.reply,
    forwardedTo: request.forwardedTo,
    updatedAt: request.updatedAt,
  };
}

const withoutTask = (action: AgentProposedAction): AgentProposedAction => {
  if (action.kind !== "send_to_thread" && action.kind !== "start_thread") return action;
  const { task: _task, ...rest } = action;
  return rest;
};

/** The request with a handling computer's state laid over it; a field left out is cleared. */
export function applyAgentState(request: AgentRequest, state: AgentStateFields): AgentRequest {
  return {
    ...request,
    status: state.status,
    proposal:
      state.proposal === undefined || state.proposal === null
        ? null
        : { ...state.proposal, draft: state.proposal.draft ?? "" },
    decision:
      state.decision === undefined || state.decision === null
        ? null
        : { ...state.decision, text: state.decision.text ?? "" },
    execution: state.execution ?? null,
    reply: state.reply ?? null,
    forwardedTo: state.forwardedTo ?? null,
    updatedAt: state.updatedAt,
  };
}
