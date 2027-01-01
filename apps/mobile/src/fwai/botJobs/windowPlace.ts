// fwai: takes the reader to where fwai Bot's window speaks of a job, through the thread's message
// jump (older history, the short highlight), or to the window's end when there is no such place.
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState } from "react";

import {
  finishThreadMessageJump,
  pendingThreadMessageJump,
  requestThreadMessageJump,
  subscribeThreadMessageJump,
} from "../../features/threads/threadMessageJump";
import { scopedThreadKey } from "../../lib/scopedEntities";

/** How each thread on screen scrolls to its end. */
const ends = new Map<string, () => void>();
/** A page opened for its end that is not on screen yet; one that never comes is forgotten. */
let entering: { readonly threadKey: string; readonly at: number } | null = null;
const ENTERS_WITHIN_MS = 5_000;
let stopWatching: (() => void) | null = null;

/** Whether a thread coming on screen was opened for its end. */
export const entersAtEnd = (threadKey: string) =>
  entering?.threadKey === threadKey && Date.now() - entering.at < ENTERS_WITHIN_MS;

/** Lets a click on a job scroll this thread to its end while it is on screen. */
export function attachThreadEnd(threadKey: string, toEnd: () => void): () => void {
  ends.set(threadKey, toEnd);
  if (entering?.threadKey === threadKey) entering = null;
  return () => {
    if (ends.get(threadKey) === toEnd) ends.delete(threadKey);
  };
}

/**
 * For the thread screen; whether it was opened for its end, whatever else threads open at. Its
 * list starts there by itself, so a new screen is not scrolled as well.
 */
export function useThreadEnd(threadKey: string, scrollToEnd: () => void): boolean {
  const [opensAtEnd] = useState(() => entersAtEnd(threadKey));
  const toEnd = useEffectEvent(scrollToEnd);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this thread's native list for clicks on fwai Bot's jobs
  useEffect(() => attachThreadEnd(threadKey, () => toEnd()), [threadKey]);
  return opensAtEnd;
}

export function showInWindow(
  window: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  messageId: MessageId | null,
  /** What the last jump that landed highlights. */
  landedOn: () => { readonly messageId: MessageId } | null,
) {
  const threadKey = scopedThreadKey(window.environmentId, window.threadId);
  stopWatching?.();
  stopWatching = null;
  entering = null;
  if (messageId === null) {
    // One still on its way would take the reader off the end again.
    finishThreadMessageJump(threadKey);
    const toEnd = ends.get(threadKey);
    if (toEnd === undefined) entering = { threadKey, at: Date.now() };
    else toEnd();
    return;
  }
  const highlighted = landedOn();
  requestThreadMessageJump(threadKey, messageId);
  const stop = subscribeThreadMessageJump(() => {
    if (pendingThreadMessageJump(threadKey) === messageId) return;
    stop();
    stopWatching = null;
    // A jump that landed says so right after it let go; one that found nothing never does.
    queueMicrotask(() => {
      const now = landedOn();
      const landed = now !== highlighted && now?.messageId === messageId;
      // A thread that was left meanwhile has no end to scroll to, and none is kept for later.
      if (!landed && pendingThreadMessageJump(threadKey) === null) ends.get(threadKey)?.();
    });
  });
  stopWatching = stop;
}
