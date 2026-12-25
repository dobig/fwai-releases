// fwai: the "Group bot" folder at the end of the phone list and the iPad sidebar.
// A live group AI's thread lists there (or in Working while it works), a retired one in Settled;
// neither offers pin, settle or snooze, and a live one no swipe actions. The "Automations" folder
// follows it, styled as Settled.
import { useAtomValue } from "@effect/atom-react";
import {
  createStableGroupBotKeys,
  GROUP_BOT_FOLDER_LABEL,
  type GroupBotThreadKeys,
  groupBotEnvironmentsKey,
  groupBotShellKeys,
  groupBotThreadOverride,
  isGroupBotShell,
  isGroupBotThreadKey,
} from "@t3tools/client-runtime/state/chat";
import {
  automationThreadOverride,
  automationsReadable,
  unloadedAutomationCount,
} from "@t3tools/client-runtime/state/fwai-automation-threads";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural, useMessages } from "gt-react-native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { memo, useEffect, useMemo, useState } from "react";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ThreadListShowMoreRow } from "../../features/threads/thread-list-items";
import type { ThreadListLayout } from "../../features/threads/threadList";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { chatBotsState, groupBotTopicsByThreadAtom } from "../../state/chat";
import { useQuietThreadShell } from "../../state/entities";
import { threadFamilies } from "../../state/threads";
import {
  automationPages,
  automationsLimitAtom,
  automationsRequestedAtom,
  showMoreAutomations,
} from "../fwaiAutomationPages";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  type AutomationsPaging,
  automationsShownByMore,
  buildFwaiGroupBotItems,
  type FwaiShowMoreItem,
} from "./groupBotItems";
import type { FwaiGroupBotListItem } from "./groupBotListItem";

export {
  arrangeParked,
  fwaiItemsEqual,
  hasFolder,
  rowOverrides,
  type FwaiShowMoreItem,
} from "./groupBotItems";
export { readIsGroupBotThread } from "./groupBotThreads";

type Pane = "screen" | "sidebar";

export interface FwaiGroupBotList {
  readonly keys: GroupBotThreadKeys;
  readonly expanded: boolean;
  readonly automationsExpanded: boolean;
  readonly automations: AutomationsPaging;
  readonly loaded: boolean;
  readonly selectedThreadKey: string | null;
}

/** Whether the thread is a group AI's (live or retired): its view shows no lifecycle state. */
export function useIsGroupBot(environmentId: string, threadId: string): boolean {
  const shell = useQuietThreadShell({
    environmentId: environmentId as EnvironmentId,
    threadId: threadId as ThreadId,
  });
  const fallback = useAtomValue(chatBotsState.groupBotKeysAtom(environmentId));
  return isGroupBotShell(shell, `${environmentId}:${threadId}`, fallback);
}

/** Group AI thread keys among `threads`, by their shells; the same object while they hold. */
function useGroupBotKeys(threads: ReadonlyArray<EnvironmentThreadShell>): GroupBotThreadKeys {
  const [stable] = useState(createStableGroupBotKeys);
  const fallback = useAtomValue(chatBotsState.groupBotKeysAtom(groupBotEnvironmentsKey(threads)));
  return useMemo(() => stable(groupBotShellKeys(threads, fallback)), [stable, threads, fallback]);
}

/**
 * The arrangement sheet's override: a live group AI's thread and a thread in Automations leave it
 * (`null`), a retired group AI's is settled. The sheet has no Working section.
 */
export function useArrangementOverride(threads: ReadonlyArray<EnvironmentThreadShell>) {
  const keys = useGroupBotKeys(threads);
  return useMemo(
    () =>
      groupBotThreadOverride<EnvironmentThreadShell>(
        keys,
        { workingShelfEnabled: false, isWorking: () => false },
        automationThreadOverride({ now: () => new Date().toISOString() }),
      ),
    [keys],
  );
}

/** The group AI threads among `threads`, and whether the folder is open. */
export function useFwaiGroupBotList(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  selectedThreadKey: string | null,
  /** The list's project scope, as its Settled shelf's. */
  scope: {
    readonly environmentId: EnvironmentId | null;
    readonly projectRefs: HomeProjectScope["projectRefs"] | null;
    readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  },
): FwaiGroupBotList {
  const keys = useGroupBotKeys(threads);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(preferences);
  const expanded = loaded && preferences.value.fwaiThreadListGroupBotExpanded === true;
  const automationsExpanded =
    loaded && preferences.value.fwaiThreadListAutomationsExpanded === true;
  const scopes = useMemo(
    () =>
      resolveOlderSettledScopes({
        environmentIds:
          scope.environmentId === null
            ? [...scope.settlementEnvironmentIds]
            : [scope.environmentId],
        projectRefs: scope.projectRefs,
      }),
    [scope.environmentId, scope.projectRefs, scope.settlementEnvironmentIds],
  );
  const automations = useAutomationsPaging(threads, automationsExpanded, scopes);
  return { keys, expanded, automationsExpanded, automations, loaded, selectedThreadKey };
}

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();

/**
 * The Automations folder's paging: how many rows it lists, and the older pages read below each
 * scope's cut, mounted into the thread list while the folder is open.
 */
function useAutomationsPaging(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  expanded: boolean,
  scopes: ReadonlyArray<OlderSettledScope>,
): AutomationsPaging {
  const limit = useAtomValue(automationsLimitAtom);
  const asked = useAtomValue(automationsRequestedAtom);
  const scopeKey = JSON.stringify(scopes);
  const pages = expanded && asked.scopeKey === scopeKey ? asked.pages : NO_PAGES;
  const requested = scopes.map((scope) => [scope, pages.get(scope.environmentId) ?? 0] as const);
  const shelf = useAtomValue(automationPages.shelfAtom(requested));
  const unloaded = unloadedAutomationCount({ scopes, shelf, threads });
  const mountKey = JSON.stringify(requested.filter(([, count]) => count > 0));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the read older pages into the shared thread registry while the folder is open
  useEffect(() => {
    const releases = (JSON.parse(mountKey) as Array<[OlderSettledScope, number]>).map(
      ([scope, count]) =>
        threadFamilies.mountRows(
          appAtomRegistry,
          scope.environmentId,
          automationPages.rowsKey(scope, count),
          automationPages.pageRowsAtom(scope, count),
        ),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [mountKey]);
  const lanes = [...shelf.values()];
  const readable = automationsReadable(shelf, unloaded);
  const loading = lanes.some((lane) => lane.status === "pending");
  const failed = lanes.some((lane) => lane.status === "failed");
  const requestedKey = JSON.stringify(requested);
  // Keyed by value, so the list's items keep their identity across renders.
  return useMemo(
    () => ({
      limit,
      scopeKey,
      requested: JSON.parse(requestedKey) as AutomationsPaging["requested"],
      unloaded,
      readable,
      loading,
      failed,
    }),
    [limit, scopeKey, requestedKey, unloaded, readable, loading, failed],
  );
}

/**
 * `buildFwaiGroupBotItems` for a screen, rebuilt only when its inputs change. The phone passes
 * its Settled shelf, whose "Show more" then moves into the list ahead of the folder.
 */
export function useFwaiGroupBotItems<T extends { readonly type: string }>(
  base: ReadonlyArray<T>,
  layout: Pick<ThreadListLayout, "fwaiOmittedThreads" | "hiddenSettledCount">,
  list: FwaiGroupBotList,
  settledExpanded = false,
  olderSettled?: { readonly loading: boolean; readonly failed: boolean },
) {
  const resolve = useMessages();
  const showMoreCount =
    settledExpanded && layout.hiddenSettledCount > 0 ? layout.hiddenSettledCount : 0;
  const showMoreState = olderSettled?.loading
    ? ("loading" as const)
    : olderSettled?.failed
      ? ("failed" as const)
      : undefined;
  const omitted = layout.fwaiOmittedThreads;
  const { keys, expanded, automationsExpanded, automations, loaded, selectedThreadKey } = list;
  const botThreadKeys = (omitted ?? [])
    .map((thread) => `${thread.environmentId}:${thread.id}`)
    .filter((threadKey) => keys.live.has(threadKey))
    .sort()
    .join("\n");
  const topics = useAtomValue(groupBotTopicsByThreadAtom(expanded ? botThreadKeys : ""));
  return useMemo(
    () =>
      buildFwaiGroupBotItems({
        base,
        omitted,
        expanded,
        automationsExpanded,
        automations,
        isGroupBot: (threadKey) => isGroupBotThreadKey(keys, threadKey),
        disabled: !loaded,
        selectedThreadKey,
        topicsOf: (thread) => topics.get(`${thread.environmentId}:${thread.id}`) ?? [],
        showMore:
          showMoreCount === 0
            ? null
            : {
                hiddenCount: showMoreCount,
                ...(showMoreState === undefined ? {} : { state: showMoreState }),
              },
        resolve,
      }),
    [
      base,
      omitted,
      keys,
      expanded,
      automationsExpanded,
      automations,
      loaded,
      selectedThreadKey,
      topics,
      showMoreCount,
      showMoreState,
      resolve,
    ],
  );
}

const AUTOMATIONS_COPY = {
  label: msg({ context: "thread list section" })`Automations`,
  running: ({ count }: { count: number }) => msg`${{ count }} running`,
  count: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} automation thread`,
        other: part`${{ count }} automation threads`,
      },
    )}`,
  collapse: msg("Collapses the automation threads."),
  expand: msg("Expands the automation threads."),
};

const COPY = {
  count: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} group bot thread`,
        other: part`${{ count }} group bot threads`,
      },
    )}`,
  collapse: msg("Collapses the group bot threads."),
  expand: msg("Expands the group bot threads."),
};

/** A folder's header, styled as the Working, Snoozed and Settled shelf headers. */
export const FwaiGroupBotShelfHeader = memo(function FwaiGroupBotShelfHeader(props: {
  readonly item: FwaiGroupBotListItem;
  readonly pane: Pane;
}) {
  const m = useMessages();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const sidebarPane = props.pane === "sidebar";
  const textToneClassName = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const { expanded, count, disabled } = props.item;
  const automations = props.item.folder === "automations";
  const copy = automations ? AUTOMATIONS_COPY : COPY;
  const running = props.item.running ?? 0;
  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggle = () =>
    void savePreferences({
      transform: (current) =>
        automations
          ? {
              fwaiThreadListAutomationsExpanded: current.fwaiThreadListAutomationsExpanded !== true,
            }
          : { fwaiThreadListGroupBotExpanded: current.fwaiThreadListGroupBotExpanded !== true },
    });
  return (
    <Pressable
      accessibilityHint={m(expanded ? copy.collapse : copy.expand)}
      accessibilityLabel={m(copy.count({ count }))}
      accessibilityRole="button"
      accessibilityState={{ disabled, expanded }}
      className={cn("min-h-8 flex-row items-center gap-2", sidebarPane ? "px-3" : "px-5")}
      disabled={disabled}
      onPress={toggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      testID={automations ? "thread-list-automations-shelf" : "thread-list-group-bot-shelf"}
    >
      <Text
        className={cn("min-w-0 flex-1 text-xs font-t3-medium", textToneClassName)}
        numberOfLines={1}
      >
        {automations ? m(AUTOMATIONS_COPY.label) : GROUP_BOT_FOLDER_LABEL}
      </Text>
      <Text className={cn("shrink-0 text-xs tabular-nums", textToneClassName)}>
        {automations && !expanded && running > 0
          ? m(AUTOMATIONS_COPY.running({ count: running }))
          : count}
      </Text>
      <SymbolView
        name="chevron.down"
        size={12}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
        style={{ transform: [{ rotate: expanded ? "0deg" : "-90deg" }] }}
      />
    </Pressable>
  );
});

export function isFwaiItem(item: {
  readonly type: string;
}): item is FwaiGroupBotListItem | FwaiShowMoreItem {
  return (
    item.type === "v2-fwai-group-bot" ||
    item.type === "v2-fwai-show-more" ||
    item.type === "v2-fwai-automations-more"
  );
}

/** A folder header, the phone's "Show more" row, or the Automations folder's "Show more". */
export function renderItem(
  item: FwaiGroupBotListItem | FwaiShowMoreItem,
  sidebar: boolean,
  onShowMore?: () => void,
) {
  const pane: Pane = sidebar ? "sidebar" : "screen";
  if (item.type === "v2-fwai-group-bot") return <FwaiGroupBotShelfHeader item={item} pane={pane} />;
  if (item.type === "v2-fwai-automations-more") {
    return (
      <ThreadListShowMoreRow
        pane={pane}
        hiddenCount={automationsShownByMore(item.more)}
        {...(item.more.state === undefined ? {} : { state: item.more.state })}
        onPress={() => showMoreAutomations(item.more)}
      />
    );
  }
  return (
    <ThreadListShowMoreRow
      pane={pane}
      hiddenCount={item.hiddenCount}
      {...(item.state === undefined ? {} : { state: item.state })}
      onPress={() => onShowMore?.()}
    />
  );
}
