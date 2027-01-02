import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";

import {
  isAgentWindowReminder,
  reminderMessageId,
  reminderRunId,
  TOOL_ITEMS,
} from "../../personalAgent/agentWindowReminderCommand.ts";
import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import { OrchestratorDispatchError } from "../Orchestrator.ts";
import type { ProjectionStoreV2 } from "../ProjectionStore.ts";

type MessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;

const dispatchError = (command: MessageDispatchCommand, cause: unknown) =>
  new OrchestratorDispatchError({ commandId: command.commandId, commandType: command.type, cause });

/**
 * The agent window's reminder only ever joins the reply it was sent for. Upstream sends a
 * steer that came too late, or that its turn never read, as a turn of its own; the reminder is
 * dropped instead, so it never starts one.
 */
export const makeAgentWindowReminderGate = <EEmit, EWrite>(deps: {
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly emit: (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
  ) => <Event extends OrchestrationV2DomainEvent>(
    event: Omit<Event, "id">,
  ) => Effect.Effect<Event, EEmit>;
  readonly writeSystemEvents: (
    events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
  ) => Effect.Effect<unknown, EWrite>;
}) => {
  const { projectionStore, idAllocator, emit, writeSystemEvents } = deps;

  /**
   * The watcher sends a reminder only while a tool call runs, but reads the run before it sends;
   * a tool call that ended in between would let the reminder land in the final answer.
   */
  const runsTool = (command: MessageDispatchCommand, runId: RunId) =>
    projectionStore
      .getThreadRecords(command.threadId, ["turnItems"], {
        turnItemRunIds: [runId],
        turnItemTypes: [...TOOL_ITEMS],
        turnItemStatuses: ["running"],
      })
      .pipe(
        Effect.map(({ turnItems }) => turnItems.length > 0),
        Effect.mapError((cause) => dispatchError(command, cause)),
      );

  /**
   * Where the reminder goes: `steer_active` into the reply it was sent for while that reply's turn
   * runs on a provider that steers without stopping its tools (the checks upstream makes before
   * steering a task report in) while one of its tool calls runs, otherwise "dropped". A dropped
   * reminder already shown reads as cancelled. "other" for every message that is not a reminder.
   */
  const route = Effect.fn("OrchestratorFwai.routeReminder")(function* (
    command: MessageDispatchCommand,
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "providerTurns" | "providerThreads" | "providerSessions"
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    if (!isAgentWindowReminder(command)) return "other" as const;
    const runId = reminderRunId(command.messageId);
    const run = projection.runs.find((candidate) => candidate.id === runId);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    const turns = projection.providerSessions.find(
      (session) => session.id === providerThread?.providerSessionId,
    )?.capabilities.turns;
    if (
      command.steerFollowUpOfRunId === undefined &&
      run?.status === "running" &&
      projection.providerTurns.some(
        (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
      ) &&
      turns?.supportsActiveSteering === true &&
      turns.activeSteeringInterruptsTools !== true &&
      !(yield* projectionStore
        .hasRunInterruptRequest(command.threadId, run.id)
        .pipe(Effect.mapError((cause) => dispatchError(command, cause)))) &&
      (yield* runsTool(command, run.id))
    ) {
      return { type: "steer_active", targetRunId: run.id } as const;
    }
    const now = yield* DateTime.now;
    const item = yield* projectionStore
      .getTurnItem({
        threadId: command.threadId,
        itemId: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
      })
      .pipe(Effect.mapError((cause) => dispatchError(command, cause)));
    if (item === null || item.status === "cancelled") {
      // A command must record an event; this one changes nothing.
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
      return "dropped" as const;
    }
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(item.runId === null ? {} : { runId: item.runId }),
      ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
      occurredAt: now,
      payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
    });
    return "dropped" as const;
  });

  /** A reminder its reply ended without reading is cancelled; it is never sent again. */
  const dropUnreadReminders = Effect.fn("OrchestratorFwai.dropUnreadReminders")(
    function* (threadId: ThreadId, runIds?: ReadonlyArray<RunId>) {
      if (!isAgentWindowThreadId(threadId)) return;
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["notification"],
        turnItemStatuses: ["pending"],
        ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
      });
      const reminders = turnItems.filter(
        (item) =>
          item.runId !== null &&
          item.id === idAllocator.derive.userTurnItem({ messageId: reminderMessageId(item.runId) }),
      );
      if (reminders.length === 0) return;
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: reminders.flatMap((item) => (item.runId === null ? [] : [item.runId])),
      });
      const now = yield* DateTime.now;
      const ended = reminders.filter((item) => {
        const run = runs.find((candidate) => candidate.id === item.runId);
        return run !== undefined && !isActiveRun(run);
      });
      if (ended.length === 0) return;
      yield* writeSystemEvents(
        ended.map((item) => ({
          type: "turn-item.updated" as const,
          threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          occurredAt: now,
          payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
        })),
      );
    },
    // Upstream's unread steers are read right after; this must never keep them from it.
    (effect, threadId, _runIds?: ReadonlyArray<RunId>) =>
      Effect.catchCause(effect, (cause) =>
        Effect.logWarning("Failed to drop an unread agent window reminder", { threadId, cause }),
      ),
  );

  return { route, dropUnreadReminders };
};
