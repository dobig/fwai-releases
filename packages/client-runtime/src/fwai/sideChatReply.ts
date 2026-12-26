import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
  type EnvironmentId,
  type FwaiChatBotDeliveryThread,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  createAssistantTextSelector,
  splitsSurrogatePair,
} from "@t3tools/shared/assistantCitations";

// fwai: opening a group request's side chat from the group lands on the message it is about, and
// "Side chat" quotes that answer in an empty composer, so a reply there is about it even after
// later runs. The draft is the user's: an automatic quote only ever fills or replaces itself.

/** "Side chat" under a reply; "open" on a failed request, which is never quoted. */
export type SideChatReplyOpening = "sideChat" | "open";

export interface SideChatReplyTarget {
  readonly messageId: MessageId;
  readonly quote: boolean;
}

/** The message to open the side chat at; null opens it as it is (an older server says none). */
export function sideChatReplyTarget(
  result: Pick<FwaiChatBotDeliveryThread, "replyMessageId" | "requestMessageId"> | null,
  opening: SideChatReplyOpening,
): SideChatReplyTarget | null {
  if (result?.replyMessageId !== undefined) {
    return { messageId: result.replyMessageId, quote: opening === "sideChat" };
  }
  if (result?.requestMessageId !== undefined) {
    return { messageId: result.requestMessageId, quote: false };
  }
  return null;
}

/**
 * The answer as a quote of its text as it reads, cut to what a quote may hold; the selector
 * still finds it in the message, so the quote opens it.
 */
export function sideChatReplyCitation(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
}): AssistantCitation | null {
  const { text } = input;
  const start = text.length - text.trimStart().length;
  let end = Math.min(text.trimEnd().length, start + ASSISTANT_CITATION_MAX_TEXT_LENGTH);
  if (splitsSurrogatePair(text, end)) end -= 1;
  const selector = createAssistantTextSelector(text, start, end);
  return selector === null
    ? null
    : {
        version: 1,
        environmentId: input.environmentId,
        threadId: input.threadId,
        messageId: input.messageId,
        ...selector,
      };
}

/**
 * The draft with `quote` in it, or null to leave the draft alone: an empty draft takes it, and
 * one holding only the untouched automatic quote (`autoQuote`) has it replaced.
 */
export function sideChatQuoteDraft(input: {
  readonly draft: string;
  readonly quote: string;
  readonly autoQuote: string | undefined;
}): string | null {
  if (input.draft.trim().length === 0) return input.quote;
  const draft = input.draft.trimEnd();
  if (input.autoQuote === undefined || draft !== input.autoQuote.trimEnd()) return null;
  return draft === input.quote.trimEnd() ? null : input.quote;
}

const autoQuotes = new Map<string, string>();

/** The draft the last automatic quote left in `draftKey`'s composer, while this app runs. */
export function sideChatAutoQuote(draftKey: string): string | undefined {
  return autoQuotes.get(draftKey);
}

export function rememberSideChatAutoQuote(draftKey: string, draft: string): void {
  autoQuotes.set(draftKey, draft);
}
