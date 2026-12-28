// fwai: a colleague's answer, shown under the notice the personal agent's window got for it. The
// notice holds nothing the colleague wrote, so the client finds the request by the notice's id
// (`personal-agent:wake:<request>:<status>`, set by PersonalAgentService) in the sent requests.
import type { AgentRequest } from "@t3tools/contracts";

import { isPersonalAgentWindowThreadId } from "./personalAgentThreads.ts";

const ITEM_PREFIX = "turn-item:message:";
const NOTICE = /^personal-agent:wake:(.+):(replied|rejected|expired)$/u;

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
};

/** The request a window's notice is about; null for any other item. */
export function agentOutcomeRequestId(item: {
  readonly type: string;
  readonly id: string;
  readonly threadId: string;
}): string | null {
  if (
    item.type !== "notification" ||
    !item.id.startsWith(ITEM_PREFIX) ||
    !isPersonalAgentWindowThreadId(item.threadId)
  ) {
    return null;
  }
  return NOTICE.exec(decoded(item.id.slice(ITEM_PREFIX.length)) ?? "")?.[1] ?? null;
}

export interface AgentOutcome {
  readonly kind: "reply" | "declined";
  readonly text: string;
}

/** What the colleague wrote; null while the sent requests do not hold it. */
export function agentOutcome(request: AgentRequest | undefined): AgentOutcome | null {
  if (request === undefined) return null;
  if (request.reply !== null) return { kind: "reply", text: request.reply.text };
  const reason = request.status === "rejected" ? request.decision?.reason?.trim() : undefined;
  return reason ? { kind: "declined", text: reason } : null;
}

/** The notice came first: the sent requests, read before it, still have the request open. */
export const agentOutcomeIsBehind = (request: AgentRequest | undefined, loaded: boolean) =>
  !loaded || request === undefined || request.status === "pending" || request.status === "accepted";
