// fwai: the "Automations" folder below Settled. A thread a scheduled task's run opened
// (schedule, webhook or "run now") lists there, settled or not and while it runs. It leaves only
// while pinned, snoozed or waiting on the user, and comes back after. Display only: the thread's
// own pin, snooze and settle state is never changed.
import type { EnvironmentThreadShell } from "./models.ts";
import { sortGroupBotThreads } from "./fwaiGroupBotThreads.ts";
import { isThreadWorking } from "./threadInbox.ts";
import type { PartitionableThread, ThreadListSection } from "./threadList.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

export type AutomationThreadInput = Pick<EnvironmentThreadShell, "fwaiScheduledTaskId">;

/** A thread a scheduled task's run opened. A bound task's target thread is not one. */
export function isAutomationThread(thread: AutomationThreadInput): boolean {
  return thread.fwaiScheduledTaskId != null;
}

type NeedsUserInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "proposedShareCount"
> & {
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
};

/** Waits on the user: an approval, a question, a guest message or a share proposal. */
export function automationThreadNeedsUser(thread: NeedsUserInput): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    thread.source?.pendingRuntimeRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    (thread.proposedShareCount ?? 0) > 0
  );
}

type AutomationPartitionThread = PartitionableThread &
  AutomationThreadInput &
  Pick<EnvironmentThreadShell, "proposedShareCount">;

export type AutomationThreadOverride<T> = (
  thread: T,
  threadKey: string,
) => { readonly section: ThreadListSection | null; readonly thread: T } | null;

/**
 * `partitionThreadList`'s override for automation threads: the folder (`null` section). One that
 * is pinned, snoozed or waiting on the user, and every other thread, is left to the list (`null`
 * result), so it lists where it would today.
 */
export function automationThreadOverride<T extends AutomationPartitionThread>(options: {
  readonly now: () => string;
}): AutomationThreadOverride<T> {
  return (thread) => {
    if (!isAutomationThread(thread) || thread.pinnedAt != null) return null;
    if (automationThreadNeedsUser(thread)) return null;
    if (effectiveSnoozed(thread, { now: options.now() })) return null;
    return { section: null, thread };
  };
}

/** The folder's order: the latest activity first, like the group bot folder. */
const sortAutomationThreads = sortGroupBotThreads;

/** Threads in the folder that are at work, for the header's "N running". */
function countRunningAutomationThreads(
  threads: ReadonlyArray<Parameters<typeof isThreadWorking>[0]>,
): number {
  let running = 0;
  for (const thread of threads) if (isThreadWorking(thread)) running += 1;
  return running;
}

export interface AutomationFolder<T> {
  /** Every thread in the folder, latest activity first. */
  readonly all: readonly T[];
  /**
   * Rows to render: the first `limit` when expanded (and the open thread's, wherever it sorts),
   * else only the open thread's.
   */
  readonly visible: readonly T[];
  /** Loaded threads past `limit` while expanded; "Show more" lists the next ones. */
  readonly hidden: number;
  readonly running: number;
}

/**
 * The folder from the threads a partition omitted: the automation threads among them, sorted, and
 * the rows it shows. A group AI's thread stays in the group bot folder (`isGroupBot`).
 */
export function buildAutomationFolder<
  T extends AutomationThreadInput &
    Parameters<typeof isThreadWorking>[0] &
    Parameters<typeof sortGroupBotThreads>[0][number],
>(input: {
  readonly omitted: readonly T[];
  readonly expanded: boolean;
  readonly keyOf: (thread: T) => string;
  readonly isGroupBot: (threadKey: string) => boolean;
  readonly selectedThreadKey: string | null;
  /** Rows an expanded folder lists; all of them when absent. */
  readonly limit?: number | undefined;
}): AutomationFolder<T> {
  const all = sortAutomationThreads(
    input.omitted.filter(
      (thread) => isAutomationThread(thread) && !input.isGroupBot(input.keyOf(thread)),
    ),
  );
  const isSelected = (thread: T) => input.keyOf(thread) === input.selectedThreadKey;
  const limit = input.limit ?? all.length;
  const visible = input.expanded
    ? all.filter((thread, index) => index < limit || isSelected(thread))
    : all.filter(isSelected);
  return {
    all,
    visible,
    hidden: input.expanded ? Math.max(0, all.length - limit) : 0,
    running: countRunningAutomationThreads(all),
  };
}

export * from "./fwaiAutomationPages.ts";
