// fwai: when a colleague's approved work is over, and which run is its result. A turn that ends
// while its subtasks or background work go on is not the end: the turn they wake is.
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Notification,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts";

import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
} from "../orchestration-v2/RestartBackgroundNote.ts";

interface WorkRecords {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "delegatedCompletion" | "notification">
  >;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "runId" | "status" | "completionDelivery">
  >;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks">
  >;
}

/** A provider's word that work of its own went on or ended; other notices come of other things. */
const isProviderWake = ({ source }: OrchestrationV2Notification) =>
  source.kind === "command" ||
  source.kind === "subagent" ||
  source.kind === "background_task" ||
  (source.kind === "monitor" && source.pullRequest === undefined);

/**
 * The runs of one request: those assigned to it, and the runs they lead to, which carry no mark of
 * it. A wake for a subtask names the run that started it; a provider's own wake names none and, as
 * for the client it answers (`wakeOriginClientFields`), comes of the last turn before it. A run
 * someone else started stays theirs, also when a subtask's report was steered into it.
 */
export const requestRuns = (
  { runs, messages }: Pick<WorkRecords, "runs" | "messages">,
  isAssigned: (run: OrchestrationV2Run) => boolean,
): ReadonlyArray<OrchestrationV2Run> => {
  const messageOf = new Map(messages.map((message) => [message.id, message]));
  const own = new Set<string>();
  const lastTurn = new Map<string | null, string>();
  const sourceOf = (run: OrchestrationV2Run) => {
    const message = messageOf.get(run.userMessageId);
    return (
      message?.delegatedCompletion?.parentRunId ??
      run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId ??
      message?.notification?.sourceRunId ??
      (message?.notification !== undefined && isProviderWake(message.notification)
        ? lastTurn.get(run.providerThreadId)
        : undefined)
    );
  };
  return runs
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .filter((run) => {
      const source = isAssigned(run)
        ? run.id
        : run.linkTask === undefined
          ? sourceOf(run)
          : undefined;
      const owned = source === run.id || (source !== undefined && own.has(source));
      if (owned) own.add(run.id);
      // A run that waits for its turn has no provider thread yet.
      if (run.startedAt !== null) lastTurn.set(run.providerThreadId, run.id).set(null, run.id);
      return owned;
    });
};

/**
 * `waiting`: a turn of it runs or is queued, or what its runs started still owes it a turn, by the
 * rule for a delegated follow-up task. `last` is its latest run either way.
 */
export const requestProgress = (runs: ReadonlyArray<OrchestrationV2Run>, records: WorkRecords) => ({
  last: delegatedTaskResultRun(runs),
  waiting: delegatedTaskAwaitsWork(runs, records),
});
