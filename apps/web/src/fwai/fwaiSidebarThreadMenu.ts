import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ScopedThreadRef, ThreadGroup } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { mSource, msg, useMessages } from "gt-react";

import { openThreadFind } from "../components/chat/threadFindStore";
import { joinableGroups, useSetThreadGroups } from "../components/ThreadGroupDialog";
import {
  buildThreadActionMenuItems,
  type SidebarThreadMenuState,
  type ThreadActionMenuState,
} from "../components/threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useSidebarMobile } from "../components/ui/sidebar";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useClientSettings } from "../hooks/useSettings";
import { useThreadActions } from "../hooks/useThreadActions";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { buildPhysicalToLogicalProjectKeyMap } from "../sidebarProjectGrouping";
import { readEnvironmentSupportsAutoSettleOptOut, useProjects } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { environmentServerConfigsAtom } from "../state/server";
import { readIsSharedEnvironment } from "../state/sharing";
import { runFwaiThreadMenuAction } from "./fwaiSidebar";
import { readProfessionalMode } from "./generalMode/professionalMode";

/** What the full menu needs beyond upstream's sidebar state; see `fwaiSidebarThreadMenuFlags`. */
export interface FwaiSidebarThreadMenuExtras {
  readonly autoSettleEnabled: boolean;
  readonly autoSettleOptOut: boolean;
  readonly groups?: ReadonlyArray<ThreadGroup>;
  /** The environment offers Find in thread; it only acts on the open thread. */
  readonly canFind: boolean;
  readonly sharedEnvironment: boolean;
  readonly professionalMode?: boolean;
}

/**
 * The sidebar row menu is the chat header's full menu, fwai's items included, not upstream's
 * trimmed one. Only the open thread's row carries shortcuts, so only it offers Find.
 */
export function buildFwaiSidebarThreadMenuItems(
  state: SidebarThreadMenuState & FwaiSidebarThreadMenuExtras,
  resolve: MessageResolver = mSource,
) {
  const full: ThreadActionMenuState = {
    ...state,
    canFind: state.canFind && state.shortcutLabel !== undefined,
    // A group AI's flags set `autoSettleOptOut: false` in `supports`, so they come last.
    supports: { autoSettleOptOut: state.autoSettleOptOut, ...state.supports },
    // A shared environment lets a colleague send messages, never manage the owner's thread.
    ...(state.sharedEnvironment
      ? { canOperate: false, canTriage: false, canShareWithGuest: false, canMoveWorkspace: false }
      : {}),
  };
  return buildThreadActionMenuItems(full, resolve);
}

/** The thread's state for the full menu, spread into the sidebar's menu state. */
export function fwaiSidebarThreadMenuFlags(
  thread: EnvironmentThreadShell,
  environmentId: EnvironmentId,
): FwaiSidebarThreadMenuExtras {
  const groups = joinableGroups([thread]);
  return {
    autoSettleEnabled: thread.autoSettleDisabledAt == null,
    autoSettleOptOut: readEnvironmentSupportsAutoSettleOptOut(environmentId),
    ...(groups ? { groups } : {}),
    canFind:
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.threadFind === true,
    sharedEnvironment: readIsSharedEnvironment(environmentId),
    professionalMode: readProfessionalMode(),
  };
}

/**
 * Runs the full menu's actions upstream's sidebar handler lacks, and fwai's own. Resolves false
 * for the rest, which the sidebar runs itself.
 */
export function useFwaiSidebarThreadMenuActions() {
  const m = useMessages();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const handleNewThread = useNewThreadHandler();
  const { setThreadAutoSettle } = useThreadActions();
  const setThreadGroups = useSetThreadGroups();

  const failureToast = (title: string, error: unknown) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );

  return async (
    action: string,
    thread: EnvironmentThreadShell,
    threadRef: ScopedThreadRef,
  ): Promise<boolean> => {
    if (runFwaiThreadMenuAction(action, threadRef)) return true;
    if (action.startsWith("group:")) {
      // Read again: a group can be renamed or removed while the menu is open.
      const group = joinableGroups([thread])?.find((g) => g.id === action.slice("group:".length));
      if (group) void setThreadGroups([{ thread, group }]);
      return true;
    }
    switch (action) {
      case "find":
        openThreadFind(scopedThreadKey(threadRef));
        return true;
      case "auto-settle:enabled":
      case "auto-settle:disabled": {
        const result = await setThreadAutoSettle(threadRef, action === "auto-settle:enabled");
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          failureToast(m(msg("Failed to update auto-settle")), squashAtomCommandFailure(result));
        }
        return true;
      }
      case "project-settings": {
        const project = projects.find(
          (candidate) =>
            candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
        );
        if (!project) return true;
        const projectKey =
          buildPhysicalToLogicalProjectKeyMap({
            projects,
            settings: projectGroupingSettings,
            primaryEnvironmentId,
          }).get(derivePhysicalProjectKey(project)) ??
          deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
        if (isMobile) setOpenMobile(false);
        void router.navigate({ to: "/projects/$projectKey", params: { projectKey } });
        return true;
      }
      case "new-thread-on-branch": {
        if (isMobile) setOpenMobile(false);
        const result = await settlePromise(() =>
          handleNewThread(scopeProjectRef(threadRef.environmentId, thread.projectId), {
            branch: thread.branch,
            worktreePath: thread.worktreePath,
            envMode: thread.worktreePath ? "worktree" : "local",
            startFromOrigin: false,
          }),
        );
        if (result._tag === "Failure")
          failureToast(m(msg("Could not create thread")), squashAtomCommandFailure(result));
        return true;
      }
      default:
        return false;
    }
  };
}
