import {
  type NodeId,
  OrchestratorMcpFailure,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

type Threads = Pick<
  ThreadManagementService.ThreadManagementService["Service"],
  "getThreadEventSequence" | "getThreadRecords" | "streamStoredEventsFrom"
>;

type SecretRequestWaitOutcome =
  | { readonly kind: "answered"; readonly status: "saved" | "declined" }
  | { readonly kind: "cancelled_in_run" }
  | { readonly kind: "cancelled" };

const readFailure = (error: unknown) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `Unable to read the secret request: ${error instanceof Error ? error.message : String(error)}`,
  });

/**
 * Waits for a `request_secret` card to be answered, closed, or orphaned by its run. The thread is
 * read once, then again only when this card or its run changes; no timer.
 */
export const awaitSecretRequest = Effect.fn("FwaiSecretRequestWait.await")(function* (
  threads: Threads,
  card: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly turnItemId: TurnItemId;
    /** Records the card as cancelled once its run ends or a steer replaces the run's root. */
    readonly cancel: Effect.Effect<unknown, OrchestratorMcpFailure>;
  },
) {
  const { threadId, runId, nodeId, turnItemId, cancel } = card;
  const check = Effect.gen(function* () {
    const projection = yield* threads
      .getThreadRecords(threadId, ["runs", "turnItems"], {
        runIds: [runId],
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError(readFailure));
    const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
    const current = projection.runs.find((candidate) => candidate.id === runId);
    if (item?.type === "secret_request" && item.secretStatus !== "pending") {
      if (item.secretStatus !== "cancelled") {
        return Option.some<SecretRequestWaitOutcome>({
          kind: "answered",
          status: item.secretStatus,
        });
      }
      return Option.some<SecretRequestWaitOutcome>(
        current !== undefined &&
          !ThreadManagementService.isTerminalRunStatus(current.status) &&
          current.rootNodeId === nodeId
          ? { kind: "cancelled_in_run" }
          : { kind: "cancelled" },
      );
    }
    // A steering restart replaces the run's root: the card belongs to the superseded attempt
    // and can never be answered into it, so the call must stop blocking the agent's turn.
    if (
      current === undefined ||
      ThreadManagementService.isTerminalRunStatus(current.status) ||
      current.rootNodeId !== nodeId
    ) {
      yield* cancel;
      return Option.some<SecretRequestWaitOutcome>({ kind: "cancelled" });
    }
    return Option.none<SecretRequestWaitOutcome>();
  });

  // The cursor is taken before the first read, so a change landing between the read and the
  // subscription is replayed rather than missed.
  const afterSequence = yield* threads
    .getThreadEventSequence(threadId)
    .pipe(Effect.mapError(readFailure));
  const initial = yield* check;
  if (Option.isSome(initial)) return initial.value;
  // One stream per event type, so streamed output never reaches this wait's buffer.
  const cardUpdates = threads
    .streamStoredEventsFrom({ threadId, afterSequence, eventType: "turn-item.updated" })
    .pipe(
      Stream.filter(
        ({ event }) => event.type === "turn-item.updated" && event.payload.id === turnItemId,
      ),
    );
  const runUpdates = threads
    .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
    .pipe(Stream.filter(({ event }) => event.type === "run.updated" && event.payload.id === runId));
  const outcome = yield* Stream.merge(cardUpdates, runUpdates).pipe(
    Stream.mapError(readFailure),
    Stream.mapEffect(() => check),
    Stream.filter(Option.isSome),
    Stream.runHead,
  );
  if (Option.isSome(outcome)) return outcome.value.value;
  return yield* readFailure(new Error("The thread's event stream ended."));
});

/** Closes a card nobody answered in time; it is recorded that this is why. */
export const closeExpired =
  <E>(close: Effect.Effect<unknown, E>) =>
  <A, E2, R>(answer: Effect.Effect<Option.Option<A>, E2, R>) =>
    Effect.tap(answer, (given) =>
      Option.isSome(given)
        ? Effect.void
        : Effect.catchCause(Effect.asVoid(close), (cause) =>
            Effect.logWarning("Could not close a secret request card", { cause }),
          ),
    );
