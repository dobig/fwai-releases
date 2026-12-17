import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createFwaiUnreadFirst,
  fwaiPlanUnreadFirstDrop,
} from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import { openLinkThreadsDialog } from "../components/chat/linkGroupsDialogState";
import { openThreadShareDialog } from "../components/sharing/threadShareDialogState";
import { openThreadCopyDialog, readCanCopyThread } from "./threadCopy/threadCopyDialogState";
import { readCanShareWithOrganization, readIsSharedEnvironment } from "../state/sharing";
import { groupBotMenuFlags, readIsGroupBotThread } from "./chat/fwaiGroupBotThreads";

export interface MenuThread {
  readonly lineage: { readonly relationshipToParent: string | null };
}

/**
 * The chat header's menu: linking also needs the caller's permission, and a shared environment
 * lets a colleague send messages, never manage the owner's thread. Spread last, so it overrides.
 */
export function fwaiActionMenu(
  thread: MenuThread & { readonly environmentId: EnvironmentId; readonly id?: ThreadId },
  sharedEnvironment: boolean,
  canLinkThreads: boolean | undefined,
  supports?: { readonly titleRegeneration: boolean },
) {
  return {
    // A group AI's thread lists by its binding: no pin, settle or snooze here either.
    ...(supports === undefined || thread.id === undefined
      ? {}
      : groupBotMenuFlags(
          readIsGroupBotThread(scopeThreadRef(thread.environmentId, thread.id)),
          supports.titleRegeneration,
        )),
    canShareWithOrganization: readCanShareWithOrganization(thread.environmentId),
    canLinkThreads: canLinkThreads === true && thread.lineage.relationshipToParent !== "subagent",
    canCopyToEnvironment: readCanCopyThread(thread.environmentId),
    ...(sharedEnvironment
      ? { canOperate: false, canTriage: false, canShareWithGuest: false, canMoveWorkspace: false }
      : {}),
  };
}

/** Runs fwai's thread menu actions; false for upstream's. */
export function runFwaiThreadMenuAction(action: string, threadRef: ScopedThreadRef): boolean {
  switch (action) {
    case "share-organization":
      openThreadShareDialog(threadRef);
      return true;
    case "link-threads":
      openLinkThreadsDialog(threadRef);
      return true;
    case "copy-to-environment":
      openThreadCopyDialog(threadRef);
      return true;
    default:
      return false;
  }
}

/** A shared environment lets a colleague send messages, never manage the owner's thread. */
export function readFwaiSharedEnvironment(environmentId: EnvironmentId): boolean {
  return readIsSharedEnvironment(environmentId);
}

// The sidebar lists rows that ask for the user above read ones in Active.
const sidebarUnreadFirst = createFwaiUnreadFirst();

export const unreadFirstPass = sidebarUnreadFirst.pass;

export function planUnreadFirstDrop<
  I extends Parameters<typeof fwaiPlanUnreadFirstDrop>[2],
  P extends { readonly kind: string; readonly order?: readonly string[] },
>(plan: (input: I) => P, input: I): P {
  return fwaiPlanUnreadFirstDrop(plan, sidebarUnreadFirst.listedFirst, input);
}
