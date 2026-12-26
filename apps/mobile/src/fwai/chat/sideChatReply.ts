import {
  rememberSideChatAutoQuote,
  sideChatAutoQuote,
  sideChatQuoteDraft,
  sideChatReplyCitation,
  type SideChatReplyTarget,
} from "@t3tools/client-runtime/fwai/side-chat-reply";
import {
  threadFeedEntryMatchesSource,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { mSource } from "gt-react-native";
import { assistantCitationDraftWithinLimit } from "../../lib/composerContext";
import { citationSegments } from "../../lib/assistantCitationSelection";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  finishThreadMessageJump,
  pendingThreadMessageJump,
  requestThreadMessageJump,
} from "../../features/threads/threadMessageJump";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";

// fwai: a group request's side chat opened at the message the group shows, through the thread's
// message jump (history paging, unfolding). Every jump that lands gets a short highlight, a drag
// on the way stops this one, and "Side chat" quotes the answer in an empty composer.

/** The side chat opening still on its way; only it is stopped by a drag or quoted. */
let opening: (SideChatReplyTarget & { readonly threadKey: string }) | null = null;

export function openSideChatReply(threadKey: string, target: SideChatReplyTarget): void {
  opening = { threadKey, ...target };
  requestThreadMessageJump(threadKey, target.messageId);
}

/** The user took the scroll: the side chat stays where they put it. */
export function stopSideChatReplyJump(): void {
  if (opening === null) return;
  // A later jump to the thread (the palette's) is not this opening's to stop.
  if (pendingThreadMessageJump(opening.threadKey) === opening.messageId) {
    finishThreadMessageJump(opening.threadKey);
  }
  opening = null;
}

export interface SideChatReplyHighlightTarget {
  readonly threadKey: string;
  readonly messageId: MessageId;
  /** Each landing paints again, the same message too. */
  readonly seq: number;
}
let highlighted: SideChatReplyHighlightTarget | null = null;
let highlights = 0;
const listeners = new Set<() => void>();
/** The message a jump just landed on, while its highlight lasts. */
export const sideChatReplyHighlighted = () => highlighted;

export const setSideChatReplyHighlighted = (next: typeof highlighted) => {
  highlighted = next;
  for (const listener of listeners) listener();
};
export const subscribeSideChatReplyHighlight = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** A reply's text as the screen shows it, segment by segment as a selection quotes it. */
const renderedText = (markdown: string) =>
  citationSegments(markdown, undefined, undefined, mSource)
    .map((segment) => segment.text)
    .filter((text) => text.trim().length > 0)
    .join("\n");

/**
 * The thread screen's end of a message jump: it highlights the message, and for a "Side chat"
 * opening quotes it when the composer is free (`canCite`, and no question, approval or queued
 * edit holding it), without opening the keyboard.
 */
export function sideChatReplyLanded(
  props: {
    readonly environmentId: EnvironmentId;
    readonly selectedThread: { readonly id: ThreadId };
    readonly selectedThreadFeed: ReadonlyArray<ThreadFeedEntry>;
    readonly composerDraftKey: string | null;
    readonly queuedRunEdit: unknown;
    readonly activePendingApproval: unknown;
    readonly activePendingUserInput: unknown;
  },
  canCite: boolean,
): () => void {
  const threadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  return () => {
    const messageId = pendingThreadMessageJump(threadKey);
    finishThreadMessageJump(threadKey);
    if (messageId === null) return;
    highlights += 1;
    setSideChatReplyHighlighted({ threadKey, messageId, seq: highlights });
    const quoting = opening?.threadKey === threadKey && opening.messageId === messageId && opening;
    if (opening?.threadKey === threadKey) opening = null;
    if (!quoting || !quoting.quote) return;
    const draftKey = props.composerDraftKey;
    const canQuote =
      canCite &&
      props.queuedRunEdit === null &&
      props.activePendingApproval === null &&
      props.activePendingUserInput === null;
    if (!canQuote || draftKey === null) return;
    const entry = props.selectedThreadFeed.find((item) =>
      threadFeedEntryMatchesSource(item, messageId),
    );
    if (entry?.type !== "message" || entry.message.role !== "assistant") return;
    const citation = sideChatReplyCitation({
      environmentId: props.environmentId,
      threadId: props.selectedThread.id,
      messageId,
      text: renderedText(entry.message.text),
    });
    if (citation === null) return;
    const draft = getComposerDraftSnapshot(draftKey);
    if (draft.attachments.length > 0) return;
    const next = sideChatQuoteDraft({
      draft: draft.text,
      quote: `${serializeAssistantCitation(citation)} `,
      autoQuote: sideChatAutoQuote(draftKey),
    });
    if (next === null || !assistantCitationDraftWithinLimit(next)) return;
    setComposerDraftText(draftKey, next);
    rememberSideChatAutoQuote(draftKey, next);
  };
}
