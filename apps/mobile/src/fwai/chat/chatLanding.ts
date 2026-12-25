// fwai: how a chat conversation lands at its end, the way the thread feed does (ThreadFeed's
// reportMetrics): the list stays hidden until its rows are measured and it sits at the end.

/** The pill composer on one line: a 44pt button inside a 6pt-padded pill. */
export const CHAT_COMPOSER_LINE_HEIGHT = 56;
/** Room between the last row and the composer. */
export const CHAT_LIST_END_GAP = 16;
/** Room between the composer and the keyboard while it is open. */
export const CHAT_COMPOSER_KEYBOARD_GAP = 8;
/** Never leave a conversation hidden if following the end stalls short of it. */
export const CHAT_LANDING_FALLBACK_MS = 1000;

/** The list's end inset before the composer has been measured. */
export function chatComposerInsetEstimate(bottomInset: number): number {
  return CHAT_COMPOSER_LINE_HEIGHT + bottomInset + CHAT_LIST_END_GAP;
}

/**
 * Whether the list may show: ready, and at its end, or no longer following it (the reader
 * scrolled), or a search window that does not open at the end.
 */
export function chatListLanded(input: {
  readonly ready: boolean;
  readonly distanceFromEnd: number;
  readonly isFollowingEnd: boolean;
  readonly searchWindow: boolean;
}): boolean {
  return input.ready && (input.distanceFromEnd <= 2 || !input.isFollowingEnd || input.searchWindow);
}
