// fwai: a message of the owner's own that joins an unattended run of the personal agent's window
// puts them in it: from then on the run is attended. The run's record says so, `unattended: false`,
// so everything that reads it or takes its identity follows. Never undone, and no other thread's.
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { isUsersOwnMessage } from "../../personalAgent/agentWindowReminderCommand.ts";
import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import type { ProjectionStoreV2 } from "../ProjectionStore.ts";

type CurrentWindow = Effect.Effect<ThreadId | null>;

let currentWindow: CurrentWindow | undefined;

/** Set while the personal agent service runs; the returned function takes it away again. */
export const registerCurrentWindow = (next: CurrentWindow) => {
  currentWindow = next;
  return () => {
    if (currentWindow === next) currentWindow = undefined;
  };
};

const actsForAnother = (identity: object) =>
  ("actingAccountId" in identity && identity.actingAccountId !== undefined) ||
  ("originBotDeliveryId" in identity && identity.originBotDeliveryId !== undefined);

/**
 * Adds the run's change to a command's events when one of them puts the owner's own message into
 * an unattended run, by steering it, restarting its turn or answering its card.
 */
export const makeOwnerJoined = <EEmit>(deps: {
  readonly projectionStore: Pick<ProjectionStoreV2["Service"], "getRun">;
  readonly emit: (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
  ) => <Event extends OrchestrationV2DomainEvent>(
    event: Omit<Event, "id">,
  ) => Effect.Effect<Event, EEmit>;
}) =>
  Effect.fn("fwai.ownerJoinedRun")(function* (
    command: OrchestrationV2ServerCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    if (!("threadId" in command) || !isAgentWindowThreadId(command.threadId)) return;
    if (actsForAnother(command)) return;
    const pending = yield* Ref.get(events);
    const joined = pending.findLast(
      (event) =>
        event.type === "message.updated" &&
        event.payload.role === "user" &&
        event.payload.runId !== null &&
        isUsersOwnMessage(event.payload),
    );
    if (joined?.type !== "message.updated" || joined.payload.runId === null) return;
    const { runId } = joined.payload;
    if (currentWindow === undefined || (yield* currentWindow) !== command.threadId) return;
    const changed = pending.findLast(
      (event) =>
        (event.type === "run.updated" || event.type === "run.created") &&
        event.payload.id === runId,
    );
    const run =
      changed?.type === "run.updated" || changed?.type === "run.created"
        ? changed.payload
        : yield* deps.projectionStore
            .getRun(command.threadId, runId)
            .pipe(Effect.orElseSucceed(() => undefined));
    if (run?.unattended !== true || !isActiveRun(run) || actsForAnother(run)) return;
    yield* deps.emit(
      events,
      command,
    )({
      type: "run.updated",
      threadId: command.threadId,
      runId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: joined.occurredAt,
      payload: { ...run, unattended: false },
    });
  });

/** A write from an older snapshot of the run, as its end is, does not undo it. */
export const ownerJoinedFields = (
  stored: Pick<OrchestrationV2Run, "unattended">,
): Pick<OrchestrationV2Run, "unattended"> =>
  stored.unattended === false ? { unattended: false } : {};

/** `ownerJoinedFields` for the upsert of a run's row. */
export const ownerJoinedPayload = (sql: SqlClient.SqlClient): Statement.Fragment => sql`
  CASE
    WHEN json_type(orchestration_v2_projection_runs.payload_json, '$.unattended') = 'false'
    THEN json_set(excluded.payload_json, '$.unattended', json('false'))
    ELSE excluded.payload_json
  END
`;

/**
 * Whether these tasks are all from before the owner joined the run that delegated them: what comes
 * of them has nobody there still. Their own runs took that from it when they started.
 */
export const fromBeforeOwner = Effect.fn("fwai.fromBeforeOwner")(function* (
  projections: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
  run: Pick<OrchestrationV2Run, "unattended"> | undefined,
  tasks: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "childThreadId">>,
) {
  if (run?.unattended !== false || tasks.length === 0) return false;
  for (const task of tasks) {
    if (task.childThreadId === null) return false;
    const { runs } = yield* projections
      .getThreadRecords(task.childThreadId, ["runs"])
      .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
    // A follow-up's run names its task; the thread's first run is the task it was made for.
    const own =
      runs.find((entry) => entry.delegatedTaskId === task.id) ??
      runs.toSorted((left, right) => left.ordinal - right.ordinal)[0];
    if (own?.unattended !== true) return false;
  }
  return true;
});
