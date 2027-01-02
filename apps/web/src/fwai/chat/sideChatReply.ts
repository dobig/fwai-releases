import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  rememberSideChatAutoQuote,
  sideChatAutoQuote,
  sideChatQuoteDraft,
  sideChatReplyCitation,
} from "@t3tools/client-runtime/fwai/side-chat-reply";
import type {
  AssistantCitation,
  EnvironmentId,
  MessageId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import type { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useEffect, type RefObject } from "react";

import type { ChatComposerHandle } from "../../components/chat/ChatComposer";
import type { CitationPhase, CitedThreadSnapshot } from "../../components/chat/citationProcedure";
import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { assistantCitationRoute } from "../../lib/assistantCitationNavigation";
import { captureAssistantTextSelection } from "../../lib/assistantTextSelection";
import { randomUUID } from "../../lib/utils";
import type { TimelineEntry } from "../../session-logic";
import { readThreadShell } from "../../state/entities";
import { revealThreadPopout, showThreadPopoutCitation } from "../../threadPopoutStore";

// fwai: a group request's side chat opened at the message the group shows, through the quote
// route (the side chat's tab on its parent, a thread pop-out, older history, the scroll and its
// fading highlight). Its activation key marks it: the whole message is the highlight, a miss
// opens the side chat quietly, and "Side chat" quotes the answer as it reads on screen.

const ACTIVATION_PREFIX = "fwai-side-chat-reply:";
const HINT_LENGTH = 300;

/** What an opening does when its message is not there any more; other openings then stay quiet. */
const misses = new Map<string, () => void>();
export function missed(key: string): boolean {
  misses.get(key)?.();
  misses.delete(key);
  return isSideChatReplyActivation(key);
}

/** The one opening whose answer still waits to be quoted once it is on screen. */
let quoting: string | null = null;

export function isSideChatReplyActivation(key: string): boolean {
  return key.startsWith(ACTIVATION_PREFIX);
}

/** The group's copy of the answer stands in until the side chat's own message is on screen. */
function placeholderCitation(
  input: { environmentId: EnvironmentId; threadId: ThreadId; messageId: MessageId },
  hint: string,
): AssistantCitation {
  const trimmed = hint.trim();
  let end = Math.min(trimmed.length, HINT_LENGTH);
  if (splitsSurrogatePair(trimmed, end)) end -= 1;
  const text = end > 0 ? trimmed.slice(0, end) : "…";
  return { version: 1, ...input, text, start: 0, end: text.length, prefix: "", suffix: "" };
}

/**
 * Opens the side chat at `messageId`; a fresh activation, so the same message lands again.
 * `readShell` tells a side chat (shown as a tab on its parent) from a thread of its own.
 */
export function openSideChatReply(
  navigate: ReturnType<typeof useNavigate>,
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly quote: boolean;
    readonly hint: string;
    readonly onMiss?: () => void;
  },
  readShell: (
    ref: ScopedThreadRef,
  ) => Parameters<typeof assistantCitationRoute>[1] = readThreadShell,
) {
  const activation = `${ACTIVATION_PREFIX}${randomUUID()}`;
  quoting = input.quote ? activation : null;
  misses.clear();
  if (input.onMiss !== undefined) misses.set(activation, input.onMiss);
  const citation = placeholderCitation(input, input.hint);
  const threadRef = scopeThreadRef(input.environmentId, input.threadId);
  if (revealThreadPopout(threadRef)) {
    showThreadPopoutCitation(threadRef, { citation, activation });
    return;
  }
  void navigate({
    ...assistantCitationRoute(citation, readShell(threadRef)),
    state: { assistantCitationActivation: activation },
  });
}

/** "Open" on a failed request lands on the request's own message, which a quote never names. */
export function landsOnRequest(key: string, thread: Atom.Atom<CitedThreadSnapshot | null>) {
  if (!isSideChatReplyActivation(key)) return thread;
  return Atom.make((get) => {
    const snapshot = get(thread);
    return snapshot?.message === "other"
      ? { ...snapshot, message: "assistant" as const }
      : snapshot;
  });
}

export function opensRequest(input: { readonly key?: string | undefined }, source: TimelineEntry) {
  return (
    input.key !== undefined &&
    isSideChatReplyActivation(input.key) &&
    source.kind === "message" &&
    source.message.role === "user"
  );
}

export function requestPhase(input: {
  readonly messageId: string;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
}): CitationPhase {
  const row = input.rows.find(
    (candidate) => candidate.kind === "message" && candidate.message.id === input.messageId,
  );
  return row ? { _tag: "ready", rowId: row.id } : { _tag: "expanding" };
}

/**
 * For the quote route's source row: the whole message as the highlight of a side chat opening,
 * `resolve`'s range for any other quote. The first time it is on screen, "Side chat" quotes it.
 */
export function sideChatReplyRange(
  root: HTMLElement,
  request: { readonly key: string; readonly citation: AssistantCitation },
  resolve: (root: HTMLElement, citation: AssistantCitation) => Range | null,
): Range | null {
  if (!isSideChatReplyActivation(request.key)) return resolve(root, request.citation);
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  if (quoting === request.key) {
    quoting = null;
    quoteOnScreen(root, range, request.citation);
  }
  return range;
}

function quoteOnScreen(root: HTMLElement, range: Range, source: AssistantCitation) {
  const whole = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => range,
  } as unknown as Selection;
  const captured = captureAssistantTextSelection(root.parentElement ?? root, whole);
  if (captured === null) return;
  const citation = sideChatReplyCitation({ ...source, text: captured.selector.text });
  if (citation === null) return;
  quoters.get(scopedThreadKey(scopeThreadRef(source.environmentId, source.threadId)))?.(
    formatAssistantCitationForComposer(citation),
  );
}

const quoters = new Map<string, (quote: string) => void>();

/**
 * The thread's composer takes an automatic quote when it is free to: nothing else in the draft,
 * no question or approval holding it, nobody editing a queued message, and sending allowed.
 */
export function useSideChatReplyQuoter(
  threadRef: ScopedThreadRef | null,
  composerRef: RefObject<ChatComposerHandle | null>,
  queuedRunEdit: { readonly isEditing: boolean },
  access: { readonly canSendMessages: boolean },
) {
  const threadKey = threadRef ? scopedThreadKey(threadRef) : null;
  const blocked = queuedRunEdit.isEditing || !access.canSendMessages;
  const quote = useStableCallback((text: string) => {
    const composer = composerRef.current;
    if (blocked || composer === null || threadRef === null || threadKey === null) return;
    const context = composer.getSendContext();
    const attached =
      context.images.length +
      context.files.length +
      context.terminalContexts.length +
      context.previewAnnotations.length +
      context.reviewComments.length +
      context.threadContexts.length +
      context.environmentContexts.length;
    if (
      context.answeringPendingUserInput ||
      context.shownPendingApprovalIds.length > 0 ||
      attached > 0
    ) {
      return;
    }
    const draft = composer.readSnapshot().value;
    const next = sideChatQuoteDraft({
      draft,
      quote: text,
      autoQuote: sideChatAutoQuote(threadKey),
    });
    if (next === null) return;
    // Through the draft, not the editor: inserting would focus it and open a phone's keyboard.
    useComposerDraftStore.getState().setPrompt(threadRef, next);
    composer.resetCursorState({ prompt: next, cursor: next.length });
    rememberSideChatAutoQuote(threadKey, next);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this composer for the quote a side chat opening makes once its answer is on screen
  useEffect(() => {
    if (threadKey === null) return;
    quoters.set(threadKey, quote);
    return () => {
      if (quoters.get(threadKey) === quote) quoters.delete(threadKey);
    };
  }, [threadKey, quote]);
}
