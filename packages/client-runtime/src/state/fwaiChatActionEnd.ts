import { chatFailure } from "../relay/chatConversations.ts";
import { type AtomCommandResult, squashAtomCommandFailure } from "./runtime.ts";

/**
 * How a waited-on chat action ended. "unknown" (sent without an answer) closes what waited for
 * it, as a success does, but without the success's follow-up: the next sync shows what happened.
 */
export type ChatActionEnd = "done" | "unknown" | "failed";

export function chatActionEnd(result: AtomCommandResult<unknown, unknown>): ChatActionEnd {
  if (result._tag === "Success") return "done";
  return chatFailure(squashAtomCommandFailure(result)) === "unknown" ? "unknown" : "failed";
}
