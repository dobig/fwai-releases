import {
  agentRequestAwaitsOwner,
  agentRequestWithdrawing,
  asksToHandleRequest,
  isAgentRequestOpen,
  type AgentProposedAction,
  type AgentRequest,
} from "@t3tools/contracts";
import { type M, type Msg, msg, part, plural } from "gt-react";

import { knownCopy } from "../knownCopy";

/** What approving would do, as a phrase that follows "Approve:". */
export function agentActionCopy(action: AgentProposedAction): string | Msg {
  switch (action.kind) {
    case "answer":
      return msg("Answer");
    case "grant_access": {
      if (asksToHandleRequest(action)) return msg("Handle this request");
      const count = action.needs.length;
      return msg`${plural({ count }, { one: "Read 1 project item", other: "Read several project items" })}`;
    }
    case "send_to_thread":
      return msg("Send to one of my threads");
    case "start_thread":
      return msg("Start a thread");
    case "share_thread":
      return action.role === "viewer"
        ? msg("Share a thread to view")
        : msg("Share a thread to work in");
    case "forward":
      return msg("Forward to a colleague");
    case "decline":
      return msg("Decline");
  }
}

/** The same phrase on the approval cards of professional mode, which name the count and the role. */
export function professionalActionCopy(action: AgentProposedAction): string | Msg {
  if (action.kind === "grant_access" && !asksToHandleRequest(action)) {
    const count = action.needs.length;
    return msg`${plural({ count }, { one: "Read 1 project item", other: part`Read ${{ count }} project items` })}`;
  }
  if (action.kind === "share_thread") {
    return action.role === "viewer"
      ? msg("Share a thread as viewer")
      : msg("Share a thread as collaborator");
  }
  return agentActionCopy(action);
}

/** What the agent said of a request; null while that is only the server asking to handle it. */
export const proposalSummaryCopy = ({ proposal }: AgentRequest, m: M): string | null =>
  proposal === null || asksToHandleRequest(proposal.action) ? null : knownCopy(proposal.summary, m);

/** Whether a turn of the agent ever worked on it, whose thread can be opened. */
export const wasHandledByAgent = ({ decision, proposal }: AgentRequest): boolean =>
  !asksToHandleRequest(proposal?.action) || asksToHandleRequest(decision?.action);

/**
 * A request's state as the person who sent it sees it. `waited`: the state stood a few seconds,
 * so a wait on the other computer shows as one.
 */
export function sentRequestStatusCopy(request: AgentRequest, waited = false): string {
  if (request.cancelling === true && isAgentRequestOpen(request.status)) {
    return waited ? msg("Cancels once their computer is online") : msg("Cancelling");
  }
  switch (request.status) {
    case "pending":
      switch (request.progress) {
        case "queued":
          return msg("Sends once you're online");
        case "sent":
          return waited ? msg("Sent, waiting for their computer to come online") : msg("Sent");
        case "received":
          return msg("Received, waiting for them");
        case "answered":
          return waited ? msg("Handled, arrives once their computer is online") : msg("Handled");
        case undefined:
          return msg("Waiting for their approval");
      }
    case "accepted":
      return request.execution?.state === "running"
        ? msg("Accepted, being worked on")
        : request.execution?.state === "done" || request.execution?.state === "failed"
          ? msg("Accepted, answer being prepared")
          : msg("Accepted, waiting for their agent's environment");
    case "replied":
      return msg("Answered");
    case "rejected":
      return msg("Declined");
    case "forwarded":
      return msg("Forwarded to a colleague");
    case "expired":
      return msg("Expired without an answer");
    case "cancelled":
      return msg("Cancelled");
  }
}

/** A request's state as its recipient sees it. */
export function receivedRequestStatusCopy(request: AgentRequest, waited = false): string {
  if (agentRequestWithdrawing(request)) return msg("Withdrawn by the sender");
  if (request.submitted !== undefined) {
    return waited ? msg("Submitted, waiting for your computer") : msg("Submitted");
  }
  if (agentRequestAwaitsOwner(request)) return msg("Waiting for you");
  switch (request.status) {
    case "pending":
      return msg("Your agent is on it");
    case "accepted":
      if (asksToHandleRequest(request.decision?.action)) return msg("Allowed, your agent is on it");
      return request.decision?.action.kind === "grant_access"
        ? msg("Access granted, agent is on it")
        : msg("Approved, running");
    case "replied":
      return msg("Answered");
    case "rejected":
      return msg("Declined");
    case "forwarded":
      return msg("Forwarded");
    case "expired":
      return msg("Expired");
    case "cancelled":
      return msg("Withdrawn");
  }
}
