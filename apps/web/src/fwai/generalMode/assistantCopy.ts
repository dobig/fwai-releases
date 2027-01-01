import { asksToHandleRequest, type AgentRequest } from "@t3tools/contracts";
import type { M } from "gt-react";

import { knownCopy } from "../knownCopy";

/** What the agent said of a request; null while that is only the server asking to handle it. */
export const proposalSummaryCopy = ({ proposal }: AgentRequest, m: M): string | null =>
  proposal === null || asksToHandleRequest(proposal.action) ? null : knownCopy(proposal.summary, m);

/** Whether a turn of the agent ever worked on it, whose thread can be opened. */
export const wasHandledByAgent = ({ decision, proposal }: AgentRequest): boolean =>
  !asksToHandleRequest(proposal?.action) || asksToHandleRequest(decision?.action);
