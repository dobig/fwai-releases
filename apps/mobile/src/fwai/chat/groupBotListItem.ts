// fwai: the "Group bot" and "Automations" folders' list item, for the thread list's item union.
// No runtime imports, so the list's pure logic stays free of chat state.
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadListSection } from "@t3tools/client-runtime/state/thread-list";

/** `partitionThreadList`'s fwai override: `null` leaves a group AI's thread to the folder. */
export type ThreadOverride = (
  thread: EnvironmentThreadShell,
  threadKey: string,
) => { readonly section: ThreadListSection | null; readonly thread: EnvironmentThreadShell } | null;

/**
 * A folder's header; its rows are ordinary `v2-thread` items after it. The Automations folder's
 * shares the type, so the list's item union and equality need no second entry.
 */
export interface FwaiGroupBotListItem {
  readonly type: "v2-fwai-group-bot";
  readonly key: "v2-fwai-group-bot" | "v2-fwai-automations";
  /** Set on the Automations folder's header. */
  readonly folder?: "automations";
  readonly count: number;
  /** Automations: its threads at work, shown while it is closed. */
  readonly running?: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export function sameHeader(previous: FwaiGroupBotListItem, item: FwaiGroupBotListItem): boolean {
  return (
    previous.key === item.key &&
    previous.count === item.count &&
    previous.running === item.running &&
    previous.expanded === item.expanded &&
    previous.disabled === item.disabled
  );
}

/** Search lists a settled thread from a folder (Automations) as settled: slim, with Unsettle. */
export function settledInFolder(
  omitted: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  return omitted.filter(
    (thread) => thread.fwaiScheduledTaskId != null && thread.settledOverride === "settled",
  );
}
