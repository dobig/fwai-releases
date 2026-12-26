import {
  agentRequestAwaitsOwner,
  type AgentProposedAction,
  type AgentRequest,
} from "@t3tools/contracts";
import { type Msg, msg, part, plural } from "gt-react";

/** What approving would do, as a phrase that follows "Approve:". */
export function agentActionCopy(action: AgentProposedAction): string | Msg {
  switch (action.kind) {
    case "answer":
      return msg("Answer");
    case "grant_access": {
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
  if (action.kind === "grant_access") {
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

/** A request's state as the person who sent it sees it. */
export function sentRequestStatusCopy(request: AgentRequest): string {
  switch (request.status) {
    case "pending":
      return msg("Waiting for their approval");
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
export function receivedRequestStatusCopy(request: AgentRequest): string {
  if (agentRequestAwaitsOwner(request)) return msg("Waiting for you");
  switch (request.status) {
    case "pending":
      return msg("Your agent is on it");
    case "accepted":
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
