import type { OrchestrationV2TurnItem, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "../ProjectionStore.ts";

/**
 * A task result steered into the parent's turn. Pending means the provider queued it and has not
 * read it, so the result is still owed and a restart sends it again. A question notice shares the
 * source kind, but only it reports `updated`.
 */
export function isDelegatedResultItem(item: OrchestrationV2TurnItem) {
  return (
    item.type === "notification" &&
    item.source.kind === "delegated_task" &&
    item.outcome !== "updated"
  );
}

/** A result the provider dropped unread stays owed, so it stays pending until its run ends. */
export function delegatedSteerStatus(
  item: OrchestrationV2TurnItem | null,
  status: "pending" | "completed" | "cancelled",
) {
  return status === "cancelled" && item !== null && isDelegatedResultItem(item)
    ? "pending"
    : status;
}

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/**
 * Restart recovery of unread steers, task results included: the run-ended reaction that reopens a
 * run's unread results does not run for runs the restart itself ended, so recovery reopens them.
 * Reopening settles every pending result, so a later restart does not send one again.
 */
export const makeUnreadResultRecovery = <E1, E2>(deps: {
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly requeueUnreadSteers: (threadId: ThreadId) => Effect.Effect<void, E1>;
  readonly reopenUnreadDelegatedSteers: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<void, E2>;
}) =>
  Effect.fn("OrchestratorFwai.recoverUnreadSteers")(function* (threadId: ThreadId) {
    yield* deps.requeueUnreadSteers(threadId);
    const { turnItems } = yield* deps.projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["notification"],
      turnItemStatuses: ["pending"],
    });
    const runIds = [
      ...new Set(
        turnItems.flatMap((item) =>
          isDelegatedResultItem(item) && item.runId !== null ? [item.runId] : [],
        ),
      ),
    ];
    if (runIds.length === 0) return;
    const { runs } = yield* deps.projectionStore.getThreadRecords(threadId, ["runs"], { runIds });
    for (const run of runs) {
      if (TERMINAL_RUN_STATUSES.has(run.status)) {
        yield* deps.reopenUnreadDelegatedSteers(threadId, run.id);
      }
    }
  });
