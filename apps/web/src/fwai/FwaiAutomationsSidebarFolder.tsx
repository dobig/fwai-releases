// fwai: the "Automations" folder below Settled. A thread a scheduled task's run opened lists
// there, settled or not and while it runs; pinned, snoozed or waiting on the user it lists above.
// Its rows are not dragged in or out; their menus pin, settle and snooze as anywhere else. It lists
// a page of rows at a time, and "Show more" reads the older settled ones snapshots leave out.
import { useDroppable } from "@dnd-kit/core";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AUTOMATION_PAGE_SIZE,
  automationsReadable,
  buildAutomationFolder,
  nextAutomationPages,
  unloadedAutomationCount,
} from "@t3tools/client-runtime/state/fwai-automation-threads";
import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { CollapsibleSectionHeader } from "../components/ui/collapsible-section-header";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { threadFamilies } from "../state/threads";
import { FwaiFolderThreadRow, type FwaiGroupBotRowContext } from "./chat/FwaiGroupBotSidebarFolder";
import { automationPages } from "./fwaiAutomationPages";
import { FwaiSharedThreadsListItem } from "./fwaiSidebarSections";

/** Not a sidebar list item, so no drop plans onto it and a drop over the folder is cancelled. */
export const AUTOMATIONS_DROP_ID = "fwai-folder:automations";
const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();
const SHOW_MORE_CLASS_NAME =
  "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default";

const AUTOMATIONS_FOLDER_EXPANDED_KEY = "fwai:sidebar:automations-expanded";

const keyOf = (thread: { readonly environmentId: EnvironmentId; readonly id: string }) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id as EnvironmentThreadShell["id"]));

export interface FwaiAutomationsFolderState {
  /** Rows to render: all of them when expanded, else only the open thread's. */
  readonly threads: readonly EnvironmentThreadShell[];
  readonly count: number;
  /** Threads in the folder at work, shown on the header while it is closed. */
  readonly running: number;
  readonly expanded: boolean;
  readonly toggle: () => void;
  /** Changes with the folder's rendered rows and open state, for list motion. */
  readonly layoutKey: string;
  /** "Show more", while the folder holds or can read more rows than it lists. */
  readonly more: {
    readonly loading: boolean;
    readonly failed: boolean;
    readonly onShowMore: () => void;
  } | null;
}

export interface FwaiAutomationsSidebarShape {
  readonly threads: readonly EnvironmentThreadShell[];
  /** The list's project scope, as the Settled shelf's. */
  readonly fwaiScopes: ReadonlyArray<OlderSettledScope>;
  readonly omittedThreads: readonly EnvironmentThreadShell[];
  readonly searchableThreads: readonly EnvironmentThreadShell[];
  readonly orderedThreadKeys: readonly string[];
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly draggableThreadKeys: ReadonlySet<string>;
  readonly settledThreadKeys: ReadonlySet<string>;
}

/**
 * Adds the folder to the sidebar's threads after the group bot folder's: its threads are
 * searchable and reachable by keyboard, selection and the context menu like any row, and none of
 * them is draggable. `routeThreadKey`: the open thread, unless leaving it.
 */
export function useFwaiAutomationsSidebarThreads<S extends FwaiAutomationsSidebarShape>(
  routeThreadKey: string | null,
  isGroupBot: (threadKey: string) => boolean,
  sidebar: S,
): S & { readonly fwaiAutomations: FwaiAutomationsFolderState } {
  const [expanded, setExpanded] = useLocalStorage(
    AUTOMATIONS_FOLDER_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const toggle = () => setExpanded((value) => !value);
  const [limit, setLimit] = useState(AUTOMATION_PAGE_SIZE);
  const scopes = sidebar.fwaiScopes;
  const scopeKey = JSON.stringify(scopes);
  const [requested, setRequested] = useState({ scopeKey, pages: NO_PAGES });
  const folder = buildAutomationFolder({
    omitted: sidebar.omittedThreads,
    expanded,
    keyOf,
    isGroupBot,
    selectedThreadKey: routeThreadKey,
    limit,
  });
  // A closed folder reads no pages, so a reconnect reads none until it opens again.
  const pages = expanded && requested.scopeKey === scopeKey ? requested.pages : NO_PAGES;
  const shelfScopes = scopes.map((scope) => [scope, pages.get(scope.environmentId) ?? 0] as const);
  const shelf = useAtomValue(automationPages.shelfAtom(shelfScopes));
  const mountKey = JSON.stringify(shelfScopes.filter(([, count]) => count > 0));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the read older pages into the thread family registry while the folder is open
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
  const unloaded = unloadedAutomationCount({ scopes, shelf, threads: sidebar.threads });
  if (folder.all.length === 0 && unloaded === 0) {
    return {
      ...sidebar,
      fwaiAutomations: {
        threads: [],
        count: 0,
        running: 0,
        expanded,
        toggle,
        layoutKey: "",
        more: null,
      },
    };
  }
  const lanes = [...shelf.values()];
  const loading = lanes.some((lane) => lane.status === "pending");
  const failed = lanes.some((lane) => lane.status === "failed");
  const readable = automationsReadable(shelf, unloaded);
  const more =
    expanded && (folder.hidden > 0 || readable || loading || failed)
      ? {
          loading,
          failed,
          onShowMore: () => {
            if (loading) return;
            if (failed) {
              for (const [scope, count] of shelfScopes) {
                if (shelf.get(scope.environmentId)?.status === "failed") {
                  automationPages.retry(appAtomRegistry, scope, count);
                }
              }
              return;
            }
            setLimit((value) => value + AUTOMATION_PAGE_SIZE);
            if (folder.hidden < AUTOMATION_PAGE_SIZE) {
              setRequested({ scopeKey, pages: nextAutomationPages(pages, shelf) });
            }
          },
        }
      : null;
  const allKeys = new Set(folder.all.map(keyOf));
  const visibleKeys = folder.visible.map(keyOf);
  return {
    ...sidebar,
    searchableThreads: [...sidebar.searchableThreads, ...folder.all],
    orderedThreadKeys: [...sidebar.orderedThreadKeys, ...visibleKeys],
    threadByKey: new Map([
      ...sidebar.threadByKey,
      ...folder.visible.map((thread) => [keyOf(thread), thread] as const),
    ]),
    draggableThreadKeys: new Set([...sidebar.draggableThreadKeys].filter((k) => !allKeys.has(k))),
    // The menu, search rows and next-thread navigation read a settled thread as settled here too.
    settledThreadKeys: new Set([
      ...sidebar.settledThreadKeys,
      ...folder.all.filter((thread) => thread.settledOverride === "settled").map(keyOf),
    ]),
    fwaiAutomations: {
      threads: folder.visible,
      count: folder.all.length + unloaded,
      running: folder.running,
      expanded,
      toggle,
      layoutKey: `${expanded}:${folder.all.length + unloaded}:${more === null ? "" : "+"}:${visibleKeys.join(",")}`,
      more,
    },
  };
}

/** The folder's header and rows. With nothing listed above, the shared threads come first. */
export function FwaiAutomationsFolder(
  props: FwaiGroupBotRowContext & {
    readonly folder: FwaiAutomationsFolderState;
    readonly listEmpty: boolean;
  },
) {
  const { folder, listEmpty, ...context } = props;
  const gt = useGT();
  // The folder sits below every droppable, so its header is the nearest one under any of its rows.
  const { setNodeRef } = useDroppable({ id: AUTOMATIONS_DROP_ID });
  if (folder.count === 0) return null;
  return (
    <>
      {listEmpty ? (
        <FwaiSharedThreadsListItem routeThreadKey={context.routeRowThreadKey} anchorBottom />
      ) : null}
      <li ref={setNodeRef} data-thread-selection-safe className="relative mx-0.5 h-8 list-none">
        <CollapsibleSectionHeader
          data-sidebar-row="shelf:automations"
          onClick={folder.toggle}
          expanded={folder.expanded}
          tone="muted"
          data-testid="sidebar-automations-shelf-toggle"
          accessory={
            <span className="font-normal tabular-nums">
              {!folder.expanded && folder.running > 0
                ? gt`${{ count: folder.running }} running`
                : folder.count}
            </span>
          }
        >
          {gt({ context: "sidebar section" })`Automations`}
        </CollapsibleSectionHeader>
      </li>
      {folder.threads.map((thread) => (
        <FwaiFolderThreadRow
          key={keyOf(thread)}
          thread={thread}
          context={context}
          navigationParent="shelf:automations"
          triage
        />
      ))}
      {folder.more === null ? null : (
        <li className="list-none">
          <button
            type="button"
            data-sidebar-row="automations:more"
            data-sidebar-parent="shelf:automations"
            data-testid="sidebar-automations-show-more"
            aria-disabled={folder.more.loading}
            onClick={folder.more.onShowMore}
            className={SHOW_MORE_CLASS_NAME}
          >
            {/* Plus means "add", so revealing more uses a chevron, as Settled does. */}
            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
            {folder.more.loading
              ? gt`Loading`
              : folder.more.failed
                ? gt`Could not load older threads. Retry`
                : gt`Show more`}
          </button>
        </li>
      )}
    </>
  );
}
