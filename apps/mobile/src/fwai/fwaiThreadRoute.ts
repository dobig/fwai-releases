import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";

import { useOwnSharedRuns } from "../state/own-shared-runs";
import { useThreadCapabilities } from "../state/sharing";
import type { FwaiSharedThread } from "./fwaiThreadDetail";

type Capabilities = Pick<
  ReturnType<typeof useThreadCapabilities>,
  | "sharedEnvironment"
  | "manageThread"
  | "respondToRuntime"
  | "sendMessages"
  | "answerQuestions"
  | "answerApprovals"
  | "terminal"
  | "files"
  | "git"
  | "settings"
>;

/** What the thread route offers in a thread shared with this account (#20). */
export function fwaiThreadRouteAccess(
  capabilities: Capabilities,
  ownSharedRuns: ReadonlySet<RunId> | null,
  canOperateThread: boolean,
) {
  const sharedThread: FwaiSharedThread | null = capabilities.sharedEnvironment
    ? {
        canSendMessages: canOperateThread && capabilities.sendMessages,
        canAnswerQuestions: canOperateThread && capabilities.answerQuestions,
        canAnswerApprovals: canOperateThread && capabilities.answerApprovals,
      }
    : null;
  return {
    /** The owner's stop holds the queue; a collaborator's stop lets the next message run. */
    holdQueue: capabilities.respondToRuntime,
    respondToRuntime: capabilities.respondToRuntime,
    ownerTools: capabilities.terminal && capabilities.files && capabilities.git,
    canOperateThread:
      canOperateThread && capabilities.manageThread && capabilities.respondToRuntime,
    sharedThread,
    settings: capabilities.settings,
    /** A collaborator stops only a live run it started, never a bootstrap turn. */
    canStopThread: (awaitingBootstrapTurn: boolean, interruptibleRunId: RunId | null) =>
      capabilities.respondToRuntime
        ? awaitingBootstrapTurn || interruptibleRunId !== null
        : !awaitingBootstrapTurn &&
          interruptibleRunId !== null &&
          ownSharedRuns?.has(interruptibleRunId) === true,
  };
}

export function useFwaiThreadRoute(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null | undefined,
  canOperateThread: boolean,
) {
  const environmentId = thread?.environmentId ?? null;
  const threadId = thread?.id ?? null;
  const capabilities = useThreadCapabilities(environmentId, threadId);
  const ownSharedRuns = useOwnSharedRuns(environmentId, threadId);
  return fwaiThreadRouteAccess(capabilities, ownSharedRuns, canOperateThread);
}
