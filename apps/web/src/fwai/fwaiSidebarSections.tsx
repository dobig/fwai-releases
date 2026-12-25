import { useAtomValue } from "@effect/atom-react";
import { withoutPersonalAgentThreads } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { personalAgent } from "../state/personalAgent";
import { serverEnvironment } from "../state/server";
import { readCanShareWithOrganization } from "../state/sharing";
import type { MenuThread } from "./fwaiSidebar";
import { fwaiSidebarThreadMenuFlags } from "./fwaiSidebarThreadMenu";
import { readCanCopyThread } from "./threadCopy/threadCopyDialogState";
import { SharedThreadsSidebarSection } from "../components/sharing/SharedThreadsSidebarSection";
import { cn } from "../lib/utils";

/**
 * Shared threads sit directly above Settled, and take over its bottom anchoring (`anchorBottom`)
 * so the two stay together.
 */
export function FwaiSharedThreadsListItem(props: {
  readonly routeThreadKey: string | null;
  readonly anchorBottom: boolean;
}) {
  return (
    <li className={cn("list-none", props.anchorBottom && "mt-auto")}>
      <SharedThreadsSidebarSection routeThreadKey={props.routeThreadKey} />
    </li>
  );
}

/** Share with the organization, Link with… and Copy to… in a thread's menu, and the full menu's state. */
export function fwaiThreadMenuFlags(
  thread: MenuThread & EnvironmentThreadShell,
  environmentId: EnvironmentId,
) {
  return {
    ...fwaiSidebarThreadMenuFlags(thread, environmentId),
    canShareWithOrganization: readCanShareWithOrganization(environmentId),
    canLinkThreads:
      thread.lineage.relationshipToParent !== "subagent" &&
      appAtomRegistry.get(serverEnvironment.createLinkGroup.permissionAtom(environmentId)),
    canCopyToEnvironment: readCanCopyThread(environmentId),
  };
}

interface ListedThread {
  readonly id: string;
  readonly environmentId: string;
}

/** The personal agent has its own row at the top, so its threads stay out of the list. */
export function useFwaiSidebarThreads<T extends ListedThread>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const agent = useAtomValue(personalAgent.stateValueAtom).agent;
  return withoutPersonalAgentThreads(threads, agent);
}
