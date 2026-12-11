// fwai: the sidebar's folders below Settled: "Group bot", then "Automations"
//. Sidebar.tsx reaches both through the group bot folder's hooks, so adding a folder is
// this module's change, not the upstream file's.
import {
  EMPTY_GROUP_BOT_THREAD_KEYS,
  groupBotThreadOverride,
} from "@t3tools/client-runtime/state/chat";
import { automationThreadOverride } from "@t3tools/client-runtime/state/fwai-automation-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";

import * as GroupBot from "./chat/FwaiGroupBotSidebarFolder";
import {
  FwaiAutomationsFolder,
  type FwaiAutomationsFolderState,
  type FwaiAutomationsSidebarShape,
  useFwaiAutomationsSidebarThreads,
} from "./FwaiAutomationsSidebarFolder";

export type { GroupBotKeys } from "./chat/FwaiGroupBotSidebarFolder";
export { jumpRowKeys, menuFlags, useFwaiGroupBotKeys } from "./chat/FwaiGroupBotSidebarFolder";

/**
 * Both folders as one for the sidebar: `threads`, `count` and `layoutKey` cover both, listed
 * group bot first. `isGroupBot`, `triageable` and `expanded` stay the group bot folder's.
 */
export interface FwaiFoldersState extends GroupBot.FwaiGroupBotFolderState {
  readonly groupBot: GroupBot.FwaiGroupBotFolderState;
  readonly automations: FwaiAutomationsFolderState;
}

/**
 * The sidebar's partition override: a group AI's thread by its binding, then an automation
 * thread, before the optimistic drop's, so a drop never moves either into a folder.
 */
export function fwaiGroupBotOverride<T extends EnvironmentThreadShell>(
  input: {
    readonly fwaiGroupBotKeys?: GroupBot.GroupBotKeys | undefined;
    readonly workingShelfEnabled: boolean;
  },
  isWorking: (thread: T) => boolean,
) {
  const now = new Date().toISOString();
  return groupBotThreadOverride<T>(
    input.fwaiGroupBotKeys ?? EMPTY_GROUP_BOT_THREAD_KEYS,
    { workingShelfEnabled: input.workingShelfEnabled, isWorking },
    automationThreadOverride<T>({ now: () => now }),
  );
}

type SidebarThreadsShape = Parameters<typeof GroupBot.useFwaiGroupBotSidebarThreads>[1] &
  FwaiAutomationsSidebarShape;

/** The Automations folder's project scope: the Settled shelf's. */
export const automationScopes = (
  serverConfigs: ReadonlyMap<EnvironmentId, unknown>,
  scopedProjectKeys: ReadonlySet<string> | null,
) => resolveOlderSettledScopes({ environmentIds: [...serverConfigs.keys()], scopedProjectKeys });

/** Adds both folders' threads to the sidebar's, the group bot folder's first. */
export function useFwaiGroupBotSidebarThreads<S extends SidebarThreadsShape>(
  routeThreadKey: string | null,
  sidebar: S,
): S & { readonly fwaiGroupBot: FwaiFoldersState } {
  const withGroupBot = GroupBot.useFwaiGroupBotSidebarThreads(routeThreadKey, sidebar);
  const groupBot = withGroupBot.fwaiGroupBot;
  const withBoth = useFwaiAutomationsSidebarThreads(
    routeThreadKey,
    groupBot.isGroupBot,
    withGroupBot,
  );
  const automations = withBoth.fwaiAutomations;
  return {
    ...withBoth,
    fwaiGroupBot: {
      ...groupBot,
      groupBot,
      automations,
      threads:
        automations.threads.length === 0
          ? groupBot.threads
          : [...groupBot.threads, ...automations.threads],
      count: groupBot.count + automations.count,
      layoutKey: `${groupBot.layoutKey}|${automations.layoutKey}`,
    },
  };
}

/** Both folders' headers and rows, below Settled and its "Show more". */
export function FwaiGroupBotFolder(
  props: Omit<Parameters<typeof GroupBot.FwaiGroupBotFolder>[0], "folder"> & {
    readonly folder: FwaiFoldersState;
  },
) {
  const { folder, listEmpty, ...context } = props;
  return (
    <>
      <GroupBot.FwaiGroupBotFolder {...context} folder={folder.groupBot} listEmpty={listEmpty} />
      <FwaiAutomationsFolder
        {...context}
        folder={folder.automations}
        listEmpty={listEmpty && folder.groupBot.count === 0}
      />
    </>
  );
}
