import { useAtomValue } from "@effect/atom-react";
import { type M, msg } from "gt-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runsStartedBy } from "@t3tools/client-runtime/sharing/shared-threads";
import { resolveActiveThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import { fwaiThreadLocalCwd } from "@t3tools/client-runtime/state/fwai-local-target";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type FwaiLocalDeviceId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";

import { activeThreadDriver, fwaiGatewayRouteOf } from "../fwaiGateway/threadRoute";
import { useStopActiveLinkTask } from "../components/chat/LinkGroupsControls";
import { useSignedInUserId } from "../components/sharing/colleagues";
import { TeamPanelToggle, useTeamPanelWidthStore } from "../components/sharing/TeamPanelToggle";
import { ThreadPersonalAgentPanel } from "../components/personalAgent/AgentRequestCards";
import { AgentRequestsToggle } from "../components/personalAgent/AgentRequestsCard";
import { shortcutLabelForCommand } from "../keybindings";
import { AgentFigureHeaderButton } from "./agentFigure/AgentFigureHeaderButton";
import { useAssistantThreadTitle } from "./generalMode/assistantThread";
import { FwaiLocalTargetBar as LocalTargetBar } from "./localTarget/FwaiLocalTargetBar";

/** The agent's own conversation, whose messages carry its face. */
export { agentConversationProps } from "./agentFigure/AgentMessageFace";
/** A child thread's confirm cards, above the parent's composer beside its child approvals. */
export { FwaiChildThreadConfirmCards } from "./confirmCards/FwaiGroupConfirmCards";
/** A reply's ```options buttons send through the thread's composer. */
export {
  useInlineOptionsOptimistic,
  useInlineOptionsSender,
} from "./inlineOptions/FwaiInlineOptions";
export { useSideChatReplyQuoter } from "./chat/sideChatReply";
import { useEnvironmentScope } from "../state/session";
import { threadCapabilitiesAtom, threadCapabilitiesKey } from "../state/sharing";

export interface FwaiThreadAccess {
  /** The connection's own orchestration:operate scope. */
  readonly canOperateEnvironment: boolean;
  /** Manage the thread (upstream's canOperateThread); the owner's only in a shared thread. */
  readonly canOperateThread: boolean;
  /** A colleague in a shared thread may send messages. */
  readonly canSendMessages: boolean;
  readonly manageThread: boolean;
  readonly answerQuestions: boolean;
  readonly answerApprovals: boolean;
  readonly signedInUserId: string | null;
}

/** What this connection may do on a thread, shared with it or not (#20). */
function useFwaiThreadAccess(environmentId: EnvironmentId, threadId: ThreadId): FwaiThreadAccess {
  const canOperateEnvironment = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const capabilities = useAtomValue(
    threadCapabilitiesAtom(threadCapabilitiesKey(scopeThreadRef(environmentId, threadId))),
  );
  const signedInUserId = useSignedInUserId();
  return {
    canOperateEnvironment,
    canOperateThread: canOperateEnvironment && capabilities.manageThread,
    canSendMessages: canOperateEnvironment && capabilities.sendMessages,
    manageThread: capabilities.manageThread,
    answerQuestions: capabilities.answerQuestions,
    answerApprovals: capabilities.answerApprovals,
    signedInUserId,
  };
}

export function useFwaiChatView(environmentId: EnvironmentId, threadId: ThreadId) {
  const access = useFwaiThreadAccess(environmentId, threadId);
  const stopActiveLinkTask = useStopActiveLinkTask();
  const teamPanelWidth = useTeamPanelWidthStore((state) => state.width);
  const threadTitle = useAssistantThreadTitle(scopeThreadRef(environmentId, threadId));
  return {
    ...access,
    teamPanelWidth,
    threadTitle,
    interruptHandled: (
      runs: FwaiOwnRuns,
      projection: Pick<OrchestrationV2ThreadProjection, "runs"> | null | undefined,
    ) => fwaiInterruptHandled(stopActiveLinkTask, runs, environmentId, projection),
  };
}

export interface FwaiOwnRuns {
  /** In someone else's shared thread, the runs this account started: the only ones it manages. */
  readonly ownRunIds: ReadonlySet<RunId> | null;
  readonly ownActiveRunId: RunId | null;
  readonly canInterrupt: boolean;
}

export function fwaiOwnRuns(
  access: Pick<FwaiThreadAccess, "manageThread" | "canOperateThread" | "canSendMessages"> & {
    readonly signedInUserId: string | null;
  },
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages"> | null | undefined,
): FwaiOwnRuns {
  const ownRunIds = access.manageThread ? null : runsStartedBy(projection, access.signedInUserId);
  let ownActiveRunId: RunId | null = null;
  if (ownRunIds !== null && projection) {
    const run = resolveActiveThreadRun(projection);
    ownActiveRunId = run !== null && ownRunIds.has(run.id) ? run.id : null;
  }
  return {
    ownRunIds,
    ownActiveRunId,
    canInterrupt: access.canOperateThread || (access.canSendMessages && ownActiveRunId !== null),
  };
}

/**
 * Runs before upstream's interrupt: a collaborator stops only its own run, and the owner stops the
 * live link task instead (which interrupts this turn and tells the requester who stopped it).
 * Resolves true when the interrupt is handled or refused.
 */
export async function fwaiInterruptHandled(
  stopActiveLinkTask: ReturnType<typeof useStopActiveLinkTask>,
  runs: FwaiOwnRuns,
  environmentId: EnvironmentId,
  projection: Pick<OrchestrationV2ThreadProjection, "runs"> | null | undefined,
): Promise<boolean> {
  if (runs.ownRunIds !== null && runs.ownActiveRunId === null) return true;
  return runs.ownRunIds === null && stopActiveLinkTask(environmentId, projection?.runs ?? []);
}

export function fwaiInterruptInput(threadId: ThreadId, runs: FwaiOwnRuns) {
  return runs.ownActiveRunId === null
    ? { threadId }
    : { threadId, runId: runs.ownActiveRunId, holdQueue: false };
}

export function fwaiOwnRetryableRunIds<Id extends RunId>(
  runIds: ReadonlySet<Id>,
  runs: FwaiOwnRuns,
): ReadonlySet<Id> {
  const own = runs.ownRunIds;
  return own === null ? runIds : new Set([...runIds].filter((runId) => own.has(runId)));
}

export function fwaiGatewayThreadOf(
  projection: {
    readonly thread: Parameters<typeof activeThreadDriver>[0] & {
      readonly fwaiGatewayProjectId?: string | null | undefined;
    };
  } | null,
  activeProviderThread: Parameters<typeof fwaiGatewayRouteOf>[0],
) {
  if (projection === null) return null;
  return {
    driver: activeProviderThread?.driver ?? activeThreadDriver(projection.thread),
    codexRoute: fwaiGatewayRouteOf(activeProviderThread),
    projectId: projection.thread.fwaiGatewayProjectId ?? null,
  };
}

export function fwaiSendDisabledReason(
  access: Pick<FwaiThreadAccess, "canOperateEnvironment">,
  m: M,
): string {
  return access.canOperateEnvironment
    ? m(msg("You can view this shared thread."))
    : m(msg("This connection cannot change threads."));
}

export function fwaiRightPanelWidthProps(
  surfaceKind: string | null | undefined,
  teamPanelWidth: number | null,
  upstreamStorageKey: string,
): { widthStorageKey: string; defaultWidth?: number } {
  if (surfaceKind !== "team") return { widthStorageKey: upstreamStorageKey };
  return {
    widthStorageKey: "t3code:team-panel-width",
    ...(teamPanelWidth === null ? {} : { defaultWidth: teamPanelWidth }),
  };
}

export function FwaiPanelToggles(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly keybindings: Parameters<typeof shortcutLabelForCommand>[0];
}) {
  return (
    <>
      <AgentFigureHeaderButton />
      <AgentRequestsToggle threadRef={props.threadRef} />
      {props.threadRef ? (
        <TeamPanelToggle
          threadRef={props.threadRef}
          shortcutLabel={shortcutLabelForCommand(props.keybindings, "team.toggle")}
        />
      ) : null}
    </>
  );
}

export function FwaiThreadPersonalAgentPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}) {
  if (props.threadId === null) return null;
  return <ThreadPersonalAgentPanel environmentId={props.environmentId} threadId={props.threadId} />;
}

/** The composer's computer bar, from what ChatView already holds. */
export function FwaiLocalTargetBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly fwaiView: Pick<FwaiThreadAccess, "canOperateThread">;
  readonly envMode: string;
  readonly activeProject: { readonly workspaceRoot: string } | null | undefined;
  readonly activeThread: { readonly worktreePath: string | null } | null | undefined;
  readonly serverProjection: {
    readonly thread: { readonly fwaiLocalTarget?: FwaiLocalDeviceId | null | undefined };
  } | null;
}) {
  return (
    <LocalTargetBar
      environmentId={props.environmentId}
      threadId={props.threadId}
      canOperateThread={props.fwaiView.canOperateThread}
      cwd={fwaiThreadLocalCwd({
        workspaceRoot: props.activeProject?.workspaceRoot,
        worktreePath: props.activeThread?.worktreePath,
        newWorktree: props.envMode === "worktree",
      })}
      remembered={props.serverProjection?.thread.fwaiLocalTarget ?? null}
    />
  );
}
