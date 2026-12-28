// fwai: the owner's own message from their client that joins a running turn (a steer, a restart
// with it, a promoted queued message) lends that turn its client; a turn that had none or a
// borrowed one still asks before using it. A colleague's, group chat's or unattended turn is never
// changed, and nobody else's steer changes any.
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import type { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { type ClientSource, isOwners } from "./wakeSourceClient.ts";
import { ownerJoinedPayload } from "./windowAttendance.ts";

type ClientOf = ClientSource & Pick<OrchestrationV2Run, "inheritedOriginClient">;

/** The client the steer's own message came from: only the owner's own, never one it borrowed. */
const ownClient = (source: ClientOf | undefined) =>
  source?.originClientSessionId !== undefined &&
  source.inheritedOriginClient !== true &&
  isOwners(source)
    ? source.originClientSessionId
    : undefined;

/** The steered turn with the steer's client, or undefined when it keeps its own. */
const steeredRun = (
  target: OrchestrationV2Run,
  steer: ClientOf | undefined,
): OrchestrationV2Run | undefined => {
  const client = ownClient(steer);
  if (client === undefined || !isOwners(target) || target.originClientSessionId === client) {
    return undefined;
  }
  const borrowed =
    target.originClientSessionId === undefined || target.inheritedOriginClient === true;
  return {
    ...target,
    originClientSessionId: client,
    ...(borrowed ? { inheritedOriginClient: true } : {}),
    originClientSteerCount: (target.originClientSteerCount ?? 0) + 1,
  };
};

type Steered = Pick<
  OrchestrationV2Run,
  "originClientSessionId" | "inheritedOriginClient" | "originClientSteerCount"
>;

/** A write from an older snapshot of the run (its end is one) keeps the client a steer gave it. */
export const steeredClientFields = (current: Steered | undefined, next: Steered): Steered =>
  current?.originClientSessionId !== undefined &&
  (current.originClientSteerCount ?? 0) > (next.originClientSteerCount ?? 0)
    ? {
        originClientSessionId: current.originClientSessionId,
        ...(current.inheritedOriginClient === true ? { inheritedOriginClient: true } : {}),
        originClientSteerCount: current.originClientSteerCount,
      }
    : {};

/** `steeredClientFields` for the upsert of a run's row. */
const steeredClientPayload = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
): Statement.Fragment => sql`
  json_patch(
    ${payload},
    CASE
      WHEN json_type(orchestration_v2_projection_runs.payload_json, '$.originClientSessionId') = 'text'
        AND COALESCE(orchestration_v2_projection_runs.payload_json ->> '$.originClientSteerCount', 0)
          > COALESCE(excluded.payload_json ->> '$.originClientSteerCount', 0)
      THEN json_object(
        'originClientSessionId',
        orchestration_v2_projection_runs.payload_json -> '$.originClientSessionId',
        'inheritedOriginClient',
        CASE
          WHEN json_type(orchestration_v2_projection_runs.payload_json, '$.inheritedOriginClient') = 'true'
          THEN json('true')
          ELSE excluded.payload_json -> '$.inheritedOriginClient'
        END,
        'originClientSteerCount',
        orchestration_v2_projection_runs.payload_json -> '$.originClientSteerCount'
      )
      ELSE '{}'
    END
  )
`;

/**
 * Where the steer's message came from: the message itself, the owner's async answer (an agent's
 * is no one's word), or the run a promoted queued message kept.
 */
const steerSource = Effect.fnUntraced(function* (
  command: Extract<
    OrchestrationV2ServerCommand,
    {
      readonly type:
        | "message.dispatch"
        | "queued-message.promote-to-steer"
        | "runtime-request.respond";
    }
  >,
  messageId: string,
  getRun: (runId: OrchestrationV2Run["id"]) => Effect.Effect<OrchestrationV2Run | undefined>,
) {
  if (command.type === "message.dispatch") {
    return command.messageId === messageId ? command : undefined;
  }
  if (command.type === "runtime-request.respond") {
    return command.createdBy !== "agent" && messageId === `async-answer:${command.requestId}`
      ? command
      : undefined;
  }
  const queued = yield* getRun(command.queuedRunId);
  return queued?.userMessageId === messageId ? queued : undefined;
});

const latestRun = (pending: ReadonlyArray<OrchestrationV2DomainEvent>, runId: string) => {
  const changed = pending.findLast(
    (event) =>
      (event.type === "run.updated" || event.type === "run.created") && event.payload.id === runId,
  );
  return changed?.type === "run.updated" || changed?.type === "run.created"
    ? changed.payload
    : undefined;
};

/** Adds the steered run's change to a command's events when the owner's message steered it. */
export const makeSteerClient = <EEmit>(deps: {
  readonly projectionStore: Pick<ProjectionStoreV2["Service"], "getRun">;
  readonly emit: (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
  ) => <Event extends OrchestrationV2DomainEvent>(
    event: Omit<Event, "id">,
  ) => Effect.Effect<Event, EEmit>;
}) =>
  Effect.fn("fwai.steerClient")(function* (
    command: OrchestrationV2ServerCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    if (
      command.type !== "message.dispatch" &&
      command.type !== "queued-message.promote-to-steer" &&
      command.type !== "runtime-request.respond"
    ) {
      return;
    }
    const pending = yield* Ref.get(events);
    const steer = pending.findLast(
      (event) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "user_message" &&
        (event.payload.inputIntent === "steer" ||
          event.payload.inputIntent === "promoted_queued_to_steer"),
    );
    if (
      steer?.type !== "turn-item.updated" ||
      steer.payload.type !== "user_message" ||
      steer.payload.runId === null ||
      steer.payload.createdBy !== "user" ||
      steer.payload.scheduledTaskId !== undefined
    ) {
      return;
    }
    const getRun = (runId: OrchestrationV2Run["id"]) =>
      latestRun(pending, runId) === undefined
        ? deps.projectionStore
            .getRun(command.threadId, runId)
            .pipe(Effect.orElseSucceed(() => undefined))
        : Effect.succeed(latestRun(pending, runId));
    const source = yield* steerSource(command, steer.payload.messageId, getRun);
    const target = yield* getRun(steer.payload.runId);
    const changed = target === undefined ? undefined : steeredRun(target, source);
    if (changed === undefined) return;
    yield* deps.emit(
      events,
      command,
    )({
      type: "run.updated",
      threadId: command.threadId,
      runId: changed.id,
      providerInstanceId: changed.providerInstanceId,
      occurredAt: steer.occurredAt,
      payload: changed,
    });
  });

/** What fwai keeps of a run's stored row when an older snapshot of it is written. */
export const fwaiRunPayload = (sql: SqlClient.SqlClient) =>
  steeredClientPayload(sql, ownerJoinedPayload(sql));
