// fwai: keeps a reply's "Other" input above the keyboard. The thread feed lifts its content for
// the keyboard only while it is scrolled to the end, so an input higher up would stay behind the
// keyboard and the composer; this scrolls the feed by what is covered.
import type { LegendListRef } from "@legendapp/list/react-native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, type RefObject } from "react";
import { Keyboard, type TextInputInstance } from "react-native";

import { scopedThreadKey } from "../../lib/scopedEntities";

/** Room the composer takes above the keyboard before the feed knows its measured height. */
const COMPOSER_CLEARANCE = 96;

interface FeedScroll {
  readonly scrollBy: (delta: number) => void;
  /** What covers the feed's bottom above the keyboard: the composer and its gap. */
  readonly clearance: number;
}

/**
 * The mounted feeds by thread key. A pushed thread keeps the screen below it mounted and the
 * inspector shows a second thread beside the first, so each feed holds only its own entry.
 */
const feeds = new Map<string, FeedScroll>();

/** Lets the "Other" inputs in this thread's replies scroll its feed. */
export function useInlineOptionsFeedScroll(
  listRef: RefObject<LegendListRef | null>,
  feed: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly contentBottomInset?: number | undefined;
  },
) {
  const threadKey = scopedThreadKey(feed.environmentId, feed.threadId);
  const clearance = feed.contentBottomInset || COMPOSER_CLEARANCE;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the mounted feed's scroll for the inputs its rows hold, and removes it when the feed goes
  useEffect(() => {
    const entry: FeedScroll = {
      clearance,
      scrollBy: (delta) => {
        const list = listRef.current;
        if (list)
          void list.scrollToOffset({ offset: list.getState().scroll + delta, animated: true });
      },
    };
    feeds.set(threadKey, entry);
    return () => {
      if (feeds.get(threadKey) === entry) feeds.delete(threadKey);
    };
  }, [listRef, threadKey, clearance]);
}

// Android draws edge to edge (React Native 0.88), so window and screen coordinates agree.
function revealAbove(threadKey: string, input: TextInputInstance, keyboardTop: number) {
  input.measureInWindow((_x, top, _width, height) => {
    const feed = feeds.get(threadKey);
    if (!feed) return;
    const covered = top + height - (keyboardTop - feed.clearance);
    if (covered > 0) feed.scrollBy(covered);
  });
}

/**
 * Scrolls `input` into view above the keyboard in `threadKey`'s feed, now or once the keyboard has
 * opened. Returns how to stop waiting, for an input that loses focus first.
 */
export function revealAboveKeyboard(
  threadKey: string,
  input: TextInputInstance | null,
): () => void {
  if (input === null) return () => {};
  const metrics = Keyboard.isVisible() ? Keyboard.metrics() : undefined;
  if (metrics) {
    revealAbove(threadKey, input, metrics.screenY);
    return () => {};
  }
  const subscription = Keyboard.addListener("keyboardDidShow", (event) => {
    subscription.remove();
    revealAbove(threadKey, input, event.endCoordinates.screenY);
  });
  return () => subscription.remove();
}
