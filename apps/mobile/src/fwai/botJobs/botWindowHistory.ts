// fwai: older history of fwai Bot's window: what is loaded is told by all its items, shown or not,
// and while they fill no screen the next page is loaded without a scroll.
import { useAtomValue } from "@effect/atom-react";
import { fillBotHistory, NO_FILL } from "@t3tools/client-runtime/fwai/bot-jobs/botHistory";
import { botWindowItems } from "@t3tools/client-runtime/fwai/bot-jobs/botWindow";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { BotWindowTurns } from "@t3tools/client-runtime/state/fwai-bot-window";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useRef } from "react";

import { useIsBotJobsWindow } from "./botJobsState";
import { botWindow } from "./botWindowState";

const NONE = Atom.make<BotWindowTurns | null>(null);

/** Everything loaded of the window, shown or not; null in any other thread. */
const useBotWindowItems = (ref: ScopedThreadRef | null) => {
  const inWindow = useIsBotJobsWindow(ref);
  const turns = useAtomValue(inWindow && ref !== null ? botWindow.turnsAtom(ref) : NONE);
  return turns?.items ?? null;
};
/** A message that is loaded and that the window does not show, so nothing can scroll to it. */
export function useBotHidesMessage(ref: ScopedThreadRef | null, messageId: string | null): boolean {
  const items = useBotWindowItems(ref);
  if (items === null || messageId === null) return false;
  const holds = ({ item, sourceItemId }: (typeof items)[number]) =>
    sourceItemId === messageId || ("messageId" in item && item.messageId === messageId);
  return items.some(holds) && !botWindowItems(items).some(holds);
}

/** The oldest item loaded of the window; undefined in any other thread. */
export function useBotHistory(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly controls:
    | {
        readonly hasMoreHistory: boolean;
        readonly loading: boolean;
        readonly error: string | null;
        readonly onLoadEarlier: () => void;
      }
    | undefined;
  /** Once laid out, whether what shows is at least a screen high. */
  readonly fillsScreen: () => boolean;
}): string | null | undefined {
  const { controls, fillsScreen, threadRef } = input;
  const items = useBotWindowItems(threadRef);
  const oldest = items === null ? undefined : (items[0]?.sourceItemId ?? null);
  const threadKey = threadRef === null ? "" : scopedThreadKey(threadRef);
  const latest = useRef({ controls, fillsScreen });
  const fill = useRef(NO_FILL);
  const hasMore = controls?.hasMoreHistory === true;
  const loading = controls?.loading === true;
  const error = controls?.error ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the frame below reads the callbacks of the last commit
  useEffect(() => {
    latest.current = { controls, fillsScreen };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the next page from the server once the list laid out the last one
  useEffect(() => {
    if (oldest === undefined || !hasMore || loading) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const next = fillBotHistory(fill.current, {
          threadKey,
          oldest,
          hasMore,
          loading,
          error,
          fillsScreen: latest.current.fillsScreen(),
        });
        fill.current = next.state;
        if (next.load) latest.current.controls?.onLoadEarlier();
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [error, hasMore, loading, oldest, threadKey]);
  return oldest;
}
