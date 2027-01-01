import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { ThreadCommandExecutor } from "../ThreadCommandExecutor.ts";

// fwai: a queued run for another computer's link task asks its requester whether the task is
// still wanted before it starts after a restart. While it asks, the thread's queue does not start
// it on its own; a person starting it by hand still can.

/** Holds one queued run's automatic start while `until` runs, then lets its thread's queue go on. */
export type LinkRunStartHold = <E, R>(
  threadId: ThreadId,
  runId: RunId,
  until: Effect.Effect<void, E, R>,
) => Effect.Effect<void, E, R>;

/** What the queue's start was told about the run that just ended, for its failure guards. */
export interface QueueStartOptions {
  readonly failedRunId?: RunId;
  readonly endedRunId?: RunId;
  readonly latestRunEnded?: boolean;
  readonly userStarted?: boolean;
}

export const makeLinkRunStartHolds = () => {
  // Each held run, and what the starts the queue tried meanwhile were told (null for none).
  const held = new Map<RunId, QueueStartOptions | null>();
  return {
    /**
     * Whether the queue starting this run on its own waits. A later start told less, such as a
     * mode change's, keeps what an earlier one knew of the run that ended.
     */
    holds: (runId: RunId, options: QueueStartOptions | undefined) => {
      if (options?.userStarted === true || !held.has(runId)) return false;
      held.set(runId, {
        ...held.get(runId),
        ...(options?.failedRunId === undefined ? {} : { failedRunId: options.failedRunId }),
        ...(options?.endedRunId === undefined ? {} : { endedRunId: options.endedRunId }),
        ...(options?.latestRunEnded === undefined
          ? {}
          : { latestRunEnded: options.latestRunEnded }),
      });
      return true;
    },
    /**
     * A start the queue skipped meanwhile happens once the hold ends, told the same about the run
     * that ended; a hold nothing tried to pass leaves the queue alone. A shutdown only lets go.
     */
    hold:
      <E>(
        threads: Pick<ThreadCommandExecutor["Service"], "withLock">,
        startNextQueuedRun: (
          threadId: ThreadId,
          options: QueueStartOptions,
        ) => Effect.Effect<unknown, E>,
      ): LinkRunStartHold =>
      (threadId, runId, until) =>
        Effect.suspend(() => {
          held.set(runId, null);
          return until.pipe(
            Effect.onExit((exit) => {
              const skipped = held.get(runId) ?? null;
              held.delete(runId);
              if (
                skipped === null ||
                (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
              ) {
                return Effect.void;
              }
              return threads.withLock(threadId, startNextQueuedRun(threadId, skipped)).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to start a held link run's queue", {
                    threadId,
                    runId,
                    cause,
                  }),
                ),
              );
            }),
          );
        }),
  };
};
