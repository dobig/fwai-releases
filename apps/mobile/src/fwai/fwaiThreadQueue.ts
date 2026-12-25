import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";

import { useOwnSharedRuns } from "../state/own-shared-runs";

interface QueueWorkflow {
  readonly canPromoteToSteer: boolean;
  readonly activeRun?: { readonly id: RunId } | null;
}

/**
 * In someone else's shared thread (#20) a collaborator manages only the runs it started
 * (`ownRuns`; null for the owner): it steers only into its own live turn, acts only on its own
 * queued messages, and never resumes the owner's held queue.
 */
export function fwaiThreadQueueAccess<W extends QueueWorkflow>(
  workflow: W | null,
  ownRuns: ReadonlySet<RunId> | null,
) {
  const isOwn = (runId: RunId) => ownRuns === null || ownRuns.has(runId);
  const ownsActiveRun =
    ownRuns === null || (workflow?.activeRun != null && ownRuns.has(workflow.activeRun.id));
  return {
    workflow:
      workflow === null || ownsActiveRun || !workflow.canPromoteToSteer
        ? workflow
        : { ...workflow, canPromoteToSteer: false },
    isOwn,
    ownsQueue: ownRuns === null,
  };
}

export function useFwaiThreadQueue<W extends QueueWorkflow>(
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  workflow: W | null,
) {
  return fwaiThreadQueueAccess(workflow, useOwnSharedRuns(target.environmentId, target.threadId));
}
