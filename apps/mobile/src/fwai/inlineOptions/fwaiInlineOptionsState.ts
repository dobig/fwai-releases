// fwai: the picks a user is making on a reply's ```options blocks, and how the composer sends
// them. Kept apart from the buttons so the composer's send path loads no native UI.
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  withPendingInlineOptionsMessages,
  type InlineOptionsTimelineMessage,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import {
  makeInlineOptionsStore,
  pendingDraft,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptionsStore";
import { makeInlineOptionsTimelineAtom } from "@t3tools/client-runtime/fwai/inline-options/inlineOptionsTimeline";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import { botJobs } from "../botJobs/botJobsState";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useStableCallback } from "../../lib/useStableCallback";
import { acknowledgedThreadMessagesAtom } from "../../state/acknowledged-thread-messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadDetails } from "../../state/threads";

export const fwaiInlineOptionsStore = makeInlineOptionsStore(appAtomRegistry);
const shownTimelineAtom = makeInlineOptionsTimelineAtom(() => environmentThreadDetails);

export const NO_TIMELINE = Atom.make<ReadonlyArray<InlineOptionsTimelineMessage>>([]);
const NO_PICKS = Atom.make(false);

/**
 * The thread's messages as the user sees them. A send waits in the outbox until it is delivered
 * and stays acknowledged until the thread shows it; both count as sent, so the reply it answers
 * is closed meanwhile and opens again if the message leaves the queue unsent.
 */
export const timelineAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  if (ref === null) return NO_TIMELINE;
  return Atom.make((get) => {
    const queued = get(threadOutboxManager.queuedMessagesByThreadKeyAtom)[threadKey] ?? [];
    const acknowledged = get(acknowledgedThreadMessagesAtom).filter(
      (message) => scopedThreadKey(message.environmentId, message.threadId) === threadKey,
    );
    return withPendingInlineOptionsMessages(
      botJobs.keepQuestions(get, ref, get(shownTimelineAtom(threadKey))),
      [...acknowledged, ...queued].map((message) => ({
        messageId: message.messageId,
        text: message.text,
      })),
    );
  }).pipe(Atom.withLabel(`fwai-inline-options-timeline:${threadKey}`));
});

/** A boolean, so the composer re-renders when it flips, not on every streamed row. */
const hasPicksAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  if (ref === null) return NO_PICKS;
  return Atom.make((get) => {
    const draft = get(fwaiInlineOptionsStore.draftAtom(ref));
    return draft !== null && pendingDraft(draft, get(timelineAtom(threadKey))) !== null;
  }).pipe(Atom.withLabel(`fwai-inline-options-has-picks:${threadKey}`));
});

interface ComposerAccessProps {
  readonly environmentId: EnvironmentId;
  readonly selectedThread: { readonly id: ThreadId };
  readonly canOperateThread: boolean;
  readonly readOnlyMessage?: string | null | undefined;
  readonly isDraft?: boolean | undefined;
}

function composerThreadKey(props: ComposerAccessProps): string | null {
  return props.canOperateThread && !props.readOnlyMessage && !props.isDraft
    ? scopedThreadKey(props.environmentId, props.selectedThread.id)
    : null;
}

/** Whether this composer would send picks, so its send button is enabled with no text. */
export function useHasPendingInlinePicks(props: ComposerAccessProps): boolean {
  const threadKey = composerThreadKey(props);
  return useAtomValue(threadKey === null ? NO_PICKS : hasPicksAtom(threadKey));
}

/** Lets the reply's buttons send through this composer; a read-only composer offers none. */
export function useInlineOptionsSender(props: ComposerAccessProps, send: () => Promise<unknown>) {
  const stableSend = useStableCallback(send);
  const threadKey = composerThreadKey(props);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this composer's send with the store the reply's buttons read, and removes it when the composer goes
  useEffect(() => {
    const ref = threadKey === null ? null : parseScopedThreadKey(threadKey);
    return ref ? fwaiInlineOptionsStore.registerSender(ref, stableSend) : undefined;
  }, [threadKey, stableSend]);
}

type ThreadLike = { readonly environmentId: EnvironmentId; readonly id: ThreadId };

/** Whether a send from the thread's composer carries picks. */
export function hasPicks(thread: ThreadLike): boolean {
  return appAtomRegistry.get(hasPicksAtom(scopedThreadKey(thread.environmentId, thread.id)));
}

/**
 * The text a message carries with the picks on the thread's newest reply put first. Only the
 * enqueued message gets it: local commands and a failed save's restored draft keep the typed text.
 */
export function withInlineOptions(thread: ThreadLike, text: string): string {
  if (!hasPicks(thread)) return text;
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const timeline = appAtomRegistry.get(
    timelineAtom(scopedThreadKey(thread.environmentId, thread.id)),
  );
  return fwaiInlineOptionsStore.composeForSend(ref, timeline, text);
}

/** Once the queued message holds the picks they leave the reply; it reads them from that message. */
export function releaseInlineOptions(thread: ThreadLike): void {
  const threadKey = scopedThreadKey(thread.environmentId, thread.id);
  const ref = parseScopedThreadKey(threadKey);
  if (ref && appAtomRegistry.get(fwaiInlineOptionsStore.draftAtom(ref)) !== null) {
    fwaiInlineOptionsStore.releaseClosed(ref, appAtomRegistry.get(timelineAtom(threadKey)));
  }
}
