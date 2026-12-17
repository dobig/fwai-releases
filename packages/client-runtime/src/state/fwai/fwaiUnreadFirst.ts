import { scopeThreadRef, scopedThreadKey } from "../../environment/scoped.ts";
import type { EnvironmentThreadShell } from "../models.ts";
import { hasUnseenRunFailure, threadWokeAt, type ThreadSnoozeShell } from "../threadSettled.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
} from "../threadStatus.ts";

export type FwaiNeedsYouThread = ThreadListRowStatusInput &
  ThreadSnoozeShell &
  Pick<EnvironmentThreadShell, "environmentId" | "id" | "settledOverride">;

/**
 * Whether an Active row asks for the user, judged by the label its row shows: a request, an
 * unseen failure or usage limit, an unseen completion (Done), or an unseen wake from snooze.
 * These list above the rows that show only a time. It reads the server's visit watermark only:
 * web's local watermark stands in on servers too old to send one, where nothing lists first.
 */
export function fwaiThreadNeedsYou(thread: FwaiNeedsYouThread, now: string): boolean {
  switch (resolveThreadListRowStatus(thread)) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "failed":
      return true;
    case "limited":
      return thread.latestRun?.status !== "failed" || hasUnseenRunFailure(thread);
    case "ready":
      return hasUnseenCompletion(thread) || wokeUnseen(thread, now);
    default:
      return false;
  }
}

// Mobile's resolveThreadListWokeAt, which web's row matches once the server sends a watermark.
function wokeUnseen(thread: FwaiNeedsYouThread, now: string): boolean {
  // Older servers cannot persist an acknowledgement, so their wakes never read as unseen.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return false;
  const wokeAtMs = Date.parse(threadWokeAt(thread, { now }) ?? "");
  if (Number.isNaN(wokeAtMs)) return false;
  const visitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return Number.isNaN(visitedAtMs) || visitedAtMs < wokeAtMs;
}

/** Stable: rows that ask for the user first, each part in the order it came in. */
function fwaiUnreadFirst<T>(threads: readonly T[], needsYou: (thread: T) => boolean): readonly T[] {
  const first: T[] = [];
  const rest: T[] = [];
  for (const thread of threads) (needsYou(thread) ? first : rest).push(thread);
  return rest.length === 0 || first.length === 0 ? threads : first.concat(rest);
}

/**
 * Active order with the Working section on: the inbox order, rows that ask for the user first.
 * The hook passes upstream's sort in, so its import in threadList.ts stays as it is.
 */
export function fwaiUnreadFirstSort<T>(
  sortByReturn: (
    threads: readonly T[],
    returnedAt: ((thread: T) => number | undefined) | undefined,
    context: readonly T[],
  ) => T[],
  active: readonly T[],
  input: {
    readonly inboxReturnAt?: ((thread: T) => number | undefined) | undefined;
    readonly fwaiNeedsYou?: ((thread: T) => boolean) | undefined;
  },
  context: readonly T[],
): readonly T[] {
  const sorted = sortByReturn(active, input.inboxReturnAt, context);
  return input.fwaiNeedsYou === undefined ? sorted : fwaiUnreadFirst(sorted, input.fwaiNeedsYou);
}

const threadKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * One per list. The open thread keeps the place it had when the user opened it, so opening an
 * unread row does not move it under the reader; it falls to the read rows once another thread
 * opens or none does. Call `pass` each time the list is partitioned.
 */
export function createFwaiUnreadFirst() {
  let listedFirst = new Set<string>();
  let openKey: string | null = null;
  let heldKey: string | null = null;
  return {
    pass(selectedKey: string | null, now: string) {
      if (selectedKey !== openKey) {
        openKey = selectedKey;
        heldKey = selectedKey !== null && listedFirst.has(selectedKey) ? selectedKey : null;
      }
      const held = heldKey;
      const first = new Set<string>();
      listedFirst = first;
      return (thread: FwaiNeedsYouThread): boolean => {
        const key = threadKeyOf(thread);
        const needsYou = key === held || fwaiThreadNeedsYou(thread, now);
        if (needsYou) first.add(key);
        return needsYou;
      };
    },
    /** Whether the last pass listed this thread above the read rows. */
    listedFirst: (key: string) => listedFirst.has(key),
  };
}

export type FwaiUnreadFirstTracker = ReturnType<typeof createFwaiUnreadFirst>;

interface FwaiActiveDropInput {
  readonly activeKey: string;
  readonly target: {
    readonly section: string;
    readonly activeOrder: readonly string[];
    readonly bounds?: unknown;
  };
  readonly activeOrder: readonly string[];
}

/**
 * Plans an Active drop against the dragged row's own part: keys do not rise across the boundary,
 * and reversed bounds would make the planner rewrite every row's key. A drop with group bounds
 * goes through as it is: the planner writes only between them, and nothing when they reverse.
 */
export function fwaiPlanUnreadFirstDrop<
  I extends FwaiActiveDropInput,
  P extends { readonly kind: string; readonly order?: readonly string[] },
>(plan: (input: I) => P, listedFirst: (key: string) => boolean, input: I): P {
  if (
    input.target.section !== "active" ||
    input.target.bounds !== undefined ||
    !input.activeOrder.some(listedFirst)
  ) {
    return plan(input);
  }
  const own = listedFirst(input.activeKey);
  const inPart = (key: string) => key === input.activeKey || listedFirst(key) === own;
  const planned = plan({
    ...input,
    target: { ...input.target, activeOrder: input.target.activeOrder.filter(inPart) },
    activeOrder: input.activeOrder.filter(inPart),
  });
  if (planned.kind !== "move-active") return planned;
  const isFirst = (key: string) => (key === input.activeKey ? own : listedFirst(key));
  return { ...planned, order: fwaiUnreadFirst(input.target.activeOrder, isFirst) };
}
