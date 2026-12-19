import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";

// fwai: a tap on a message answers it, as its Reply does; a tap on the one being answered stops.

/** Any message may be answered where one can write: a person's or an AI's, never a system note. */
export const chatCanReply = (input: {
  readonly summary: Pick<ChatConversationSummary, "canSend">;
  readonly message: Pick<ChatMessage, "authorKind" | "recalled">;
  readonly selfUserId: string | null;
}) =>
  input.summary.canSend &&
  input.selfUserId !== null &&
  input.message.authorKind !== "system" &&
  input.message.recalled === undefined;

export type ChatReplyTap = "reply" | "cancel" | "none";

/**
 * What a tap on a message does to the draft: answer it, stop answering it when it is the one
 * already answered, or nothing for one that cannot be answered.
 */
export function chatReplyTap(input: {
  readonly summary: Pick<ChatConversationSummary, "canSend">;
  readonly message: Pick<ChatMessage, "seq" | "authorKind" | "recalled">;
  readonly selfUserId: string | null;
  /** The seq the draft answers now, if any. */
  readonly replyingTo: number | undefined;
}): ChatReplyTap {
  if (!chatCanReply(input)) return "none";
  return input.replyingTo === input.message.seq ? "cancel" : "reply";
}
