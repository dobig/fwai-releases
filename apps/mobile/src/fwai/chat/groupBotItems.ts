// fwai: the "Group bot" and "Automations" folders' list items and row overrides; pure, so
// tests need no React Native.
import {
  type GroupBotThreadKeys,
  isGroupBotThreadKey,
  sortGroupBotThreads,
} from "@t3tools/client-runtime/state/chat";
import {
  AUTOMATION_PAGE_SIZE,
  buildAutomationFolder,
} from "@t3tools/client-runtime/state/fwai-automation-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isFwaiChatBotTopicThreadId } from "@t3tools/contracts";
import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";

import {
  buildThreadListRowItems,
  type ThreadListLayout,
  type ThreadListRowItem,
} from "../../features/threads/threadList";
import type { MessageResolver } from "../../i18n/messages";
import { relativeTime } from "../../lib/time";
import type { AutomationsMore } from "../fwaiAutomationPages";
import { type FwaiGroupBotListItem, sameHeader } from "./groupBotListItem";

/** Settled's "Show more" as a phone list row, so the folder can follow it. */
export interface SettledShowMoreItem {
  readonly type: "v2-fwai-show-more";
  readonly key: "v2-fwai-show-more";
  readonly hiddenCount: number;
  readonly state?: "loading" | "failed";
}

/** The Automations folder's "Show more": the next rows, or the next older pages. */
export interface FwaiAutomationsMoreItem {
  readonly type: "v2-fwai-automations-more";
  readonly key: "v2-fwai-automations-more";
  readonly more: AutomationsMore;
}

/** A fwai "Show more" row: Settled's on the phone, or the Automations folder's. */
export type FwaiShowMoreItem = SettledShowMoreItem | FwaiAutomationsMoreItem;

/** The Automations folder's paging, from `useFwaiGroupBotList`. */
export interface AutomationsPaging {
  readonly limit: number;
  readonly scopeKey: string;
  readonly requested: ReadonlyArray<readonly [OlderSettledScope, number]>;
  /** Older settled automation threads in scope not loaded yet (`unloadedAutomationCount`). */
  readonly unloaded: number;
  /** An environment has older pages left to read. */
  readonly readable: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
}

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  `${thread.environmentId}:${thread.id}`;

/**
 * The list's items with the folders after them: Settled's "Show more" first (phone), the shared
 * threads when the list held none to put them above, then each folder's header and rows, the
 * group bot folder first. Collapsed, a folder keeps only the open thread's row. The same array
 * when there is no folder. Without `isGroupBot` every omitted thread is a group AI's.
 */
export function buildFwaiGroupBotItems<T extends { readonly type: string }>(input: {
  readonly base: ReadonlyArray<T>;
  readonly omitted: ReadonlyArray<EnvironmentThreadShell> | undefined;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly selectedThreadKey: string | null;
  readonly showMore: Omit<SettledShowMoreItem, "type" | "key"> | null;
  readonly resolve?: MessageResolver;
  readonly isGroupBot?: (threadKey: string) => boolean;
  readonly automationsExpanded?: boolean;
  readonly automations?: AutomationsPaging;
  /** A group AI thread's topic side chats, listed under it while the folder is open. */
  readonly topicsOf?: (thread: EnvironmentThreadShell) => ReadonlyArray<EnvironmentThreadShell>;
}): ReadonlyArray<T | ThreadListRowItem | FwaiShowMoreItem> {
  // A search lists only its matches (no omitted threads), and keeps its own empty state.
  if (input.omitted === undefined) return input.base;
  const omitted = input.omitted;
  const unloaded = input.automations?.unloaded ?? 0;
  if (omitted.length === 0 && unloaded === 0) return input.base;
  const isGroupBot = input.isGroupBot ?? (() => true);
  const rows = (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    variantOf: (thread: EnvironmentThreadShell) => "card" | "slim" | "folder",
  ) =>
    buildThreadListRowItems({
      items: threads.map((thread, index) => ({
        thread,
        variant: variantOf(thread),
        snoozed: false,
        pinned: false,
        wokeAt: null,
        isLast: index === threads.length - 1,
      })),
      pendingTasks: [],
      ...(input.resolve === undefined ? {} : { resolve: input.resolve }),
    });
  const visibleOf = (threads: ReadonlyArray<EnvironmentThreadShell>, expanded: boolean) =>
    expanded ? threads : threads.filter((thread) => keyOf(thread) === input.selectedThreadKey);

  const groupBot = sortGroupBotThreads(omitted.filter((thread) => isGroupBot(keyOf(thread))));
  const automationsExpanded = input.automationsExpanded ?? false;
  const automations = buildAutomationFolder({
    omitted,
    expanded: automationsExpanded,
    keyOf,
    isGroupBot,
    selectedThreadKey: input.selectedThreadKey,
    limit: input.automations?.limit,
  });
  const paging = input.automations;
  const automationsMore: FwaiAutomationsMoreItem[] =
    automationsExpanded &&
    paging !== undefined &&
    (automations.hidden > 0 || paging.readable || paging.loading || paging.failed)
      ? [
          {
            type: "v2-fwai-automations-more",
            key: "v2-fwai-automations-more",
            more: {
              hidden: automations.hidden,
              unloaded: paging.unloaded,
              scopeKey: paging.scopeKey,
              requested: paging.requested,
              ...(paging.loading
                ? { state: "loading" as const }
                : paging.failed
                  ? { state: "failed" as const }
                  : {}),
            },
          },
        ]
      : [];
  const groupBotItems =
    groupBot.length === 0
      ? []
      : [
          {
            type: "v2-fwai-group-bot",
            key: "v2-fwai-group-bot",
            count: groupBot.length,
            expanded: input.expanded,
            disabled: input.disabled,
          } satisfies FwaiGroupBotListItem,
          ...rows(
            input.expanded && input.topicsOf !== undefined
              ? groupBot.flatMap((thread) => [thread, ...input.topicsOf!(thread)])
              : visibleOf(groupBot, input.expanded),
            (thread) => (groupBot.includes(thread) ? "card" : "folder"),
          ),
        ];
  // Compact like Settled. An unsettled row keeps its status and Settle; a settled one is slim
  // (Unsettle), timed by its activity like the folder's order rather than by its settle.
  const automationItems =
    automations.all.length + unloaded === 0
      ? []
      : [
          {
            type: "v2-fwai-group-bot",
            key: "v2-fwai-automations",
            folder: "automations",
            count: automations.all.length + unloaded,
            running: automations.running,
            expanded: automationsExpanded,
            disabled: input.disabled,
          } satisfies FwaiGroupBotListItem,
          ...rows(automations.visible, (thread) =>
            thread.settledOverride === "settled" ? "slim" : "folder",
          ).map((item) =>
            item.type === "list-thread" && item.item.variant === "slim"
              ? { ...item, timeLabel: activityTimeLabel(item.item.thread, input.resolve) }
              : item,
          ),
          ...automationsMore,
        ];
  return [
    ...input.base,
    ...(input.showMore === null
      ? []
      : [
          {
            type: "v2-fwai-show-more" as const,
            key: "v2-fwai-show-more" as const,
            ...input.showMore,
          },
        ]),
    ...(input.base.some((item) => item.type === "v2-shared")
      ? []
      : [{ type: "v2-shared" as const, key: "v2-shared" as const }]),
    ...groupBotItems,
    ...automationItems,
  ];
}

function activityTimeLabel(thread: EnvironmentThreadShell, resolve: MessageResolver | undefined) {
  return relativeTime(
    resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

/** Rows the next "Show more" lists: the hidden ones and the older ones its pages read. */
export function automationsShownByMore(more: Pick<AutomationsMore, "hidden" | "unloaded">): number {
  const pending = more.hidden + more.unloaded;
  return pending > 0 ? Math.min(AUTOMATION_PAGE_SIZE, pending) : AUTOMATION_PAGE_SIZE;
}

/**
 * Whether the folders follow the list, as `buildFwaiGroupBotItems` builds them, so Settled's "Show
 * more" moves into the list before them.
 */
export function hasFolder(
  layout: Pick<ThreadListLayout, "fwaiOmittedThreads">,
  list: { readonly automations: Pick<AutomationsPaging, "unloaded"> },
): boolean {
  const omitted = layout.fwaiOmittedThreads;
  return omitted !== undefined && (omitted.length > 0 || list.automations.unloaded > 0);
}

const NO_ROW_OVERRIDES = {};

/**
 * A group AI's row offers no pin, settle, snooze or auto-settle; a live one, or one of its topics,
 * no swipe either.
 */
export function rowOverrides(
  keys: GroupBotThreadKeys,
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
) {
  const key = keyOf(thread);
  const topic = isFwaiChatBotTopicThreadId(thread.id);
  if (!topic && !isGroupBotThreadKey(keys, key)) return NO_ROW_OVERRIDES;
  return {
    settlementSupported: false,
    snoozeSupported: false,
    pinningSupported: false,
    autoSettleOptOutSupported: false,
    reorderSupported: false,
    wokeAt: null,
    ...(topic || keys.live.has(key) ? { swipeEnabled: false } : {}),
  };
}

type Override = (
  thread: EnvironmentThreadShell,
  threadKey: string,
) => { readonly section: string | null } | null;

/**
 * The arrangement sheet's parked threads (neither pinned nor active): no live group AI's, and a
 * retired one in settled whatever its own snooze, as the list shows them.
 */
export function arrangeParked<T extends EnvironmentThreadShell>(
  parked: ReadonlyArray<T>,
  override: Override | undefined,
  isSnoozed: (thread: T, options: { readonly now: string }) => boolean,
  now: string,
): { readonly snoozed: T[]; readonly settled: T[] } {
  const snoozed: T[] = [];
  const settled: T[] = [];
  for (const thread of parked) {
    const section = override?.(thread, keyOf(thread))?.section;
    if (section === null) continue;
    if (section === undefined && isSnoozed(thread, { now })) snoozed.push(thread);
    else settled.push(thread);
  }
  return { snoozed, settled };
}

/** Recycling equality for the folder's header, the phone's "Show more" and the shared threads. */
export function fwaiItemsEqual(
  previous: { readonly type: string },
  item: { readonly type: string },
): boolean | undefined {
  if (item.type === "v2-shared") return previous.type === "v2-shared";
  if (item.type === "v2-fwai-group-bot") {
    return (
      previous.type === item.type &&
      sameHeader(previous as FwaiGroupBotListItem, item as FwaiGroupBotListItem)
    );
  }
  if (item.type === "v2-fwai-show-more") {
    const before = previous as SettledShowMoreItem;
    const after = item as SettledShowMoreItem;
    return (
      before.type === after.type &&
      before.hiddenCount === after.hiddenCount &&
      before.state === after.state
    );
  }
  if (item.type === "v2-fwai-automations-more") {
    return (
      previous.type === item.type &&
      JSON.stringify((previous as FwaiAutomationsMoreItem).more) ===
        JSON.stringify((item as FwaiAutomationsMoreItem).more)
    );
  }
  return undefined;
}
