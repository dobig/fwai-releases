// fwai: the "Group bot" folder below Settled (fwai_code#236). A live group AI's thread lists
// only there (or in Working while it works), its topics' side chats under it; a retired
// one in Settled. Membership comes from the group binding on the thread shell, so rows are not
// dragged in or out and offer no pin, settle or snooze.
import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  createStableGroupBotKeys,
  EMPTY_GROUP_BOT_THREAD_KEYS,
  GROUP_BOT_FOLDER_LABEL,
  type GroupBotThreadKeys,
  groupBotEnvironmentsKey,
  groupBotShellKeys,
  isGroupBotShell,
  isGroupBotThreadKey,
  sortGroupBotThreads,
} from "@t3tools/client-runtime/state/chat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import {
  type EnvironmentId,
  isFwaiChatBotTopicThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { type ComponentProps, Fragment, useState } from "react";

import { CollapsibleSectionHeader } from "../../components/ui/collapsible-section-header";
import { SidebarThreadRow } from "../../components/sidebar/SidebarThreadRow";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useQuietThreadShell, useThreadShell } from "../../state/entities";
import { chatBotsState, groupBotTopicsAtom } from "../../state/chat";
import { groupBotMenuFlags } from "./fwaiGroupBotThreads";
import { FwaiSharedThreadsListItem } from "../fwaiSidebarSections";

const GROUP_BOT_FOLDER_EXPANDED_KEY = "fwai:sidebar:group-bot-expanded";
const NO_THREADS: readonly EnvironmentThreadShell[] = [];

const keyOf = (thread: { readonly environmentId: EnvironmentId; readonly id: string }) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id as EnvironmentThreadShell["id"]));

export type GroupBotKeys = GroupBotThreadKeys;

export { readIsGroupBotThread } from "./fwaiGroupBotThreads";

/** Whether the thread is a group AI's (live or retired): its view shows no lifecycle state. */
export function useIsGroupBotThread(threadRef: ScopedThreadRef | null): boolean {
  const shell = useQuietThreadShell(threadRef);
  const fallback = useAtomValue(chatBotsState.groupBotKeysAtom(threadRef?.environmentId ?? ""));
  return threadRef !== null && isGroupBotShell(shell, scopedThreadKey(threadRef), fallback);
}

/** Group AI thread keys among `threads`, by their shells. */
export function useFwaiGroupBotKeys(
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "environmentId" | "id" | "fwaiGroupBot">>,
): GroupBotThreadKeys {
  const [stable] = useState(createStableGroupBotKeys);
  const fallback = useAtomValue(chatBotsState.groupBotKeysAtom(groupBotEnvironmentsKey(threads)));
  return stable(groupBotShellKeys(threads, fallback));
}

export interface FwaiGroupBotFolderState {
  /** Rows to render: all of them when expanded, else only the open thread's. */
  readonly threads: readonly EnvironmentThreadShell[];
  readonly count: number;
  readonly expanded: boolean;
  readonly toggle: () => void;
  /** Live or retired group AI thread: no pin, settle or snooze anywhere it lists. */
  readonly isGroupBot: (threadKey: string) => boolean;
  readonly triageable: (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) => boolean;
  /** Changes with the folder's rendered rows and open state, for list motion. */
  readonly layoutKey: string;
}

interface SidebarThreadsShape {
  readonly omittedThreads: readonly EnvironmentThreadShell[];
  readonly fwaiGroupBotKeys: GroupBotThreadKeys | undefined;
  readonly searchableThreads: readonly EnvironmentThreadShell[];
  readonly orderedThreadKeys: readonly string[];
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly draggableThreadKeys: ReadonlySet<string>;
}

function withoutKeys(keys: ReadonlySet<string>, keys2: GroupBotThreadKeys): Set<string> {
  const next = new Set(keys);
  for (const key of keys2.live) next.delete(key);
  for (const key of keys2.retired) next.delete(key);
  return next;
}

/**
 * Adds the folder to the sidebar's threads (`routeThreadKey`: the open thread, unless leaving it): its threads are searchable and reachable by keyboard,
 * selection and the context menu like any row, and no group AI thread is draggable.
 */
export function useFwaiGroupBotSidebarThreads<S extends SidebarThreadsShape>(
  routeThreadKey: string | null,
  sidebar: S,
): S & { readonly fwaiGroupBot: FwaiGroupBotFolderState } {
  const [expanded, setExpanded] = useLocalStorage(
    GROUP_BOT_FOLDER_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const keys = sidebar.fwaiGroupBotKeys ?? EMPTY_GROUP_BOT_THREAD_KEYS;
  // A topic's side chat lists under its AI's row, and offers no pin, settle or snooze either.
  const isGroupBot = (threadKey: string) =>
    isGroupBotThreadKey(keys, threadKey) ||
    isFwaiChatBotTopicThreadId(parseScopedThreadKey(threadKey)?.threadId ?? "");
  const triageable = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
    !isGroupBot(keyOf(thread));
  const toggle = () => setExpanded((value) => !value);
  if (keys === EMPTY_GROUP_BOT_THREAD_KEYS) {
    return {
      ...sidebar,
      fwaiGroupBot: {
        threads: NO_THREADS,
        count: 0,
        expanded,
        toggle,
        isGroupBot,
        triageable,
        layoutKey: "",
      },
    };
  }
  // The rest of the omitted threads are the Automations folder's.
  const all = sortGroupBotThreads(
    sidebar.omittedThreads.filter((thread) => isGroupBot(keyOf(thread))),
  );
  const threads = expanded ? all : all.filter((thread) => keyOf(thread) === routeThreadKey);
  const visibleKeys = threads.map(keyOf);
  return {
    ...sidebar,
    searchableThreads: [...sidebar.searchableThreads, ...all],
    orderedThreadKeys: [...sidebar.orderedThreadKeys, ...visibleKeys],
    threadByKey: new Map([
      ...sidebar.threadByKey,
      ...threads.map((thread) => [keyOf(thread), thread] as const),
    ]),
    draggableThreadKeys: withoutKeys(sidebar.draggableThreadKeys, keys),
    fwaiGroupBot: {
      threads,
      count: all.length,
      expanded,
      toggle,
      isGroupBot,
      triageable,
      layoutKey: `${expanded}:${all.length}:${visibleKeys.join(",")}`,
    },
  };
}

/** The rows ⌘1–9 jump to: the folder's rows, listed last, take no jump (as on mobile). */
export function jumpRowKeys(
  orderedRowKeys: ReadonlyArray<string>,
  folder: Pick<FwaiGroupBotFolderState, "threads">,
): ReadonlyArray<string> {
  return folder.threads.length === 0
    ? orderedRowKeys
    : orderedRowKeys.slice(0, orderedRowKeys.length - folder.threads.length);
}

/** A group AI row's menu offers no pin, settle, snooze or auto-settle. Spread after `supports`. */
export function menuFlags(
  folder: Pick<FwaiGroupBotFolderState, "isGroupBot">,
  threadKey: string,
  titleRegeneration: boolean,
) {
  return groupBotMenuFlags(folder.isGroupBot(threadKey), titleRegeneration);
}

type RowProps = ComponentProps<typeof SidebarThreadRow>;

/** What the sidebar's rows share; the folder derives each row's own props from it. */
export interface FwaiGroupBotRowContext extends Pick<
  RowProps,
  | "layout"
  | "readOpensPullRequestsInRightPanel"
  | "timestampFormat"
  | "revealRef"
  | "onThreadClick"
  | "onThreadActivate"
  | "onStartRename"
  | "onRenameTitleChange"
  | "onCommitRename"
  | "onCancelRename"
  | "onContextMenu"
  | "onSettle"
  | "onActionSweepStart"
  | "onUnsettle"
  | "onSnooze"
  | "onUnsnooze"
  | "onUnpin"
  | "onAcknowledgeWoke"
  | "onFileDropThreads"
> {
  readonly multiline: boolean;
  readonly routeRowThreadKey: string | null;
  readonly routeThreadKey: string | null;
  readonly renamingThreadKey: string | null;
  readonly renamingTitle: string;
  readonly serverConfigs: { readonly has: (environmentId: EnvironmentId) => boolean };
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, RowProps["environmentMachine"]>;
  readonly projectByKey: ReadonlyMap<string, NonNullable<RowProps["project"]>>;
  readonly projectIconFallbacksByKey: ReadonlyMap<
    string,
    NonNullable<RowProps["projectIconFallbacks"]>
  >;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly providerEntriesByEnvironment: ReadonlyMap<string, RowProps["providerEntryByInstanceId"]>;
}

const EMPTY_PROVIDER_ENTRIES: RowProps["providerEntryByInstanceId"] = new Map();

/**
 * A row in a fwai folder. `triage`: the row offers pin, settle and snooze (Automations); a group
 * AI's row offers none.
 */
export function FwaiFolderThreadRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly context: FwaiGroupBotRowContext;
  readonly navigationParent: string;
  readonly triage: boolean;
  /** A group AI topic's row under its thread, drawn as a row under a thread group. */
  readonly topic?: { readonly last: boolean } | undefined;
}) {
  const { context } = props;
  // The list arranges quiet shells; the live one re-renders only this row while it streams.
  const liveThread = useThreadShell(scopeThreadRef(props.thread.environmentId, props.thread.id));
  const thread =
    liveThread === null
      ? props.thread
      : props.thread.runtime !== null
        ? asLaunchingThread(liveThread)
        : liveThread;
  const threadKey = keyOf(thread);
  const projectKey = `${thread.environmentId}:${thread.projectId}`;
  const triage = props.triage && context.serverConfigs.has(thread.environmentId);
  return (
    <SidebarThreadRow
      thread={thread}
      variant={
        props.topic !== undefined ? "outline" : context.multiline ? "folder-multiline" : "folder"
      }
      lastInGroup={props.topic?.last}
      layout={context.layout}
      navigationParent={props.navigationParent}
      variantAction={props.triage && thread.settledOverride === "settled" ? "unsettle" : "settle"}
      settlementSupported={triage}
      snoozeSupported={triage}
      pinningSupported={triage}
      multiplePullRequestsSupported={context.serverConfigs.has(thread.environmentId)}
      isPinned={false}
      dropVerb={null}
      dragOverPinned={false}
      sweepAction={null}
      snoozeWakeLabelText={null}
      wokeAt={null}
      isActive={context.routeRowThreadKey === threadKey}
      revealRef={context.routeRowThreadKey === threadKey ? context.revealRef : undefined}
      isRouteThread={context.routeThreadKey === threadKey}
      readOpensPullRequestsInRightPanel={context.readOpensPullRequestsInRightPanel}
      jumpLabel={null}
      environmentLabel={context.environmentLabelById.get(thread.environmentId) ?? null}
      environmentMachine={context.environmentMachineById.get(thread.environmentId) ?? "server"}
      project={context.projectByKey.get(projectKey) ?? null}
      projectIconFallbacks={context.projectIconFallbacksByKey.get(projectKey)}
      projectDisplayName={context.projectDisplayNameByKey.get(projectKey) ?? null}
      providerEntryByInstanceId={
        context.providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
      }
      timestampFormat={context.timestampFormat}
      onThreadClick={context.onThreadClick}
      onThreadActivate={context.onThreadActivate}
      onStartRename={context.onStartRename}
      onRenameTitleChange={context.onRenameTitleChange}
      onCommitRename={context.onCommitRename}
      onCancelRename={context.onCancelRename}
      isRenaming={context.renamingThreadKey === threadKey}
      renamingTitle={context.renamingThreadKey === threadKey ? context.renamingTitle : ""}
      onContextMenu={context.onContextMenu}
      onSettle={context.onSettle}
      onActionSweepStart={context.onActionSweepStart}
      onUnsettle={context.onUnsettle}
      onSnooze={context.onSnooze}
      onUnsnooze={context.onUnsnooze}
      onUnpin={context.onUnpin}
      onAcknowledgeWoke={context.onAcknowledgeWoke}
      onFileDropThreads={context.onFileDropThreads}
    />
  );
}

/**
 * The folder's header and rows, below Settled and its "Show more". With nothing else listed, the
 * shared threads come first and the two hold the bottom together, as they do above Settled.
 */
export function FwaiGroupBotFolder(
  props: FwaiGroupBotRowContext & {
    readonly folder: FwaiGroupBotFolderState;
    readonly listEmpty: boolean;
  },
) {
  const { folder, listEmpty, ...context } = props;
  if (folder.count === 0) return null;
  return (
    <>
      {listEmpty ? (
        <FwaiSharedThreadsListItem routeThreadKey={context.routeRowThreadKey} anchorBottom />
      ) : null}
      <li data-thread-selection-safe className="relative mx-0.5 h-8 list-none">
        <CollapsibleSectionHeader
          data-sidebar-row="shelf:group-bot"
          onClick={folder.toggle}
          expanded={folder.expanded}
          tone="muted"
          data-testid="sidebar-group-bot-shelf-toggle"
          accessory={<span className="font-normal tabular-nums">{folder.count}</span>}
        >
          {GROUP_BOT_FOLDER_LABEL}
        </CollapsibleSectionHeader>
      </li>
      {folder.threads.map((thread) => (
        <Fragment key={keyOf(thread)}>
          <FwaiFolderThreadRow
            thread={thread}
            context={context}
            navigationParent="shelf:group-bot"
            triage={false}
          />
          {folder.expanded ? <FwaiGroupBotTopicRows thread={thread} context={context} /> : null}
        </Fragment>
      ))}
    </>
  );
}

/** A group AI's topics, each its own side chat, under its row; the latest active first. */
function FwaiGroupBotTopicRows(props: {
  readonly thread: EnvironmentThreadShell;
  readonly context: FwaiGroupBotRowContext;
}) {
  const topics = useAtomValue(groupBotTopicsAtom(keyOf(props.thread)));
  return topics.map((topic, index) => (
    <FwaiFolderThreadRow
      key={keyOf(topic)}
      thread={topic}
      context={props.context}
      navigationParent="shelf:group-bot"
      triage={false}
      topic={{ last: index === topics.length - 1 }}
    />
  ));
}
