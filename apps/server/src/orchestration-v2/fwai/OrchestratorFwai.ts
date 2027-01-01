import {
  isProviderNativeSubagentThread,
  type NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";

import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import { WINDOW_LINK_REFUSAL, windowLinkVerdict } from "../../personalAgent/jobs/windowLinks.ts";
import { makeFixedWindowMode } from "../../personalAgent/windowMode.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import * as FwaiFields from "./fwaiFields.ts";
import { fromBeforeOwner } from "./windowAttendance.ts";
import { answerClientFields } from "./watchOriginClient.ts";
import { sourceClientFields } from "./wakeSourceClient.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderAdapterError,
  providerTurnForRun,
} from "../Orchestrator.ts";
import type { ProjectionRecords, ProjectionStoreV2 } from "../ProjectionStore.ts";
import type { ProviderAdapterRegistryV2 } from "../ProviderAdapterRegistry.ts";
import type { ThreadCommandExecutor } from "../ThreadCommandExecutor.ts";
import {
  decideThreadShareCommand,
  THREAD_SHARE_FAILURE,
  type ThreadShareCommand,
} from "../ThreadShareDecider.ts";

export { makeAgentWindowReminderGate } from "./agentWindowReminderGate.ts";
export { makeLinkRunStartHolds, type LinkRunStartHold } from "./linkRunStartHolds.ts";

// fwai's orchestration on top of upstream's Orchestrator: thread shares (#20), the account a run
// acts for (#20) and linked-thread tasks (#21). Orchestrator.ts builds it once and calls it from
// `// fwai:` hooks. It uses only the stores and helpers Orchestrator passes in.

export type RemoteLinkTaskUpdate =
  | {
      readonly type: "state";
      readonly state: "queued" | "running" | "waiting_for_owner_approval" | "peer_offline";
    }
  | {
      readonly type: "result";
      readonly outcome: "completed" | "failed" | "interrupted" | "stopped";
      readonly text: string;
      readonly stoppedBy?: string | undefined;
    };

export interface FwaiOrchestratorV2Shape {
  /** A remote assignee's progress or result for a task this environment's thread assigned. */
  readonly applyRemoteLinkUpdate: (
    requesterThreadId: ThreadId,
    taskId: NodeId,
    update: RemoteLinkTaskUpdate,
  ) => Effect.Effect<void, OrchestratorProjectionError>;
  /** Returns a linked thread's finished run to its requester, if that has not happened yet. */
  readonly finalizeLinkTask: (
    requesterThreadId: ThreadId,
    assigneeThreadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<void, OrchestratorProjectionError>;
}

type Events = Ref.Ref<Array<OrchestrationV2DomainEvent>>;
type Effects = Ref.Ref<Array<PendingOrchestrationEffectV2>>;
type MessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;
type LinkTaskCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "link_task.assign" | "link_task.mark-stopped" }
>;
type WorktreeKeptCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "delegated_task.worktree-kept" }
>;
type ScheduledTaskEmptyRunCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "scheduled_task.empty-run" }
>;
type ReplyCompletedCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "agent_window.reply-completed" }
>;
export type FwaiDispatchCommand =
  | ThreadShareCommand
  | LinkTaskCommand
  | WorktreeKeptCommand
  | ScheduledTaskEmptyRunCommand
  | ReplyCompletedCommand;

interface DelegatedCompletionPlan {
  readonly task: OrchestrationV2Subagent;
  readonly parentRun: OrchestrationV2Run | undefined;
  readonly message: OrchestrationV2ConversationMessage | undefined;
  readonly offer: boolean;
}

export { makeOwnerJoined } from "./windowAttendance.ts";
export { makeSteerClient } from "./steerOriginClient.ts";

/** Orchestrator internals fwai reuses; each error channel is whatever Orchestrator's has. */
export interface OrchestratorFwaiDeps<
  EEmit,
  EDispatch,
  EStop,
  EOrdinal,
  EWrite,
  EPlan,
  EOffer,
  EFinalize,
> {
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerAdapters: ProviderAdapterRegistryV2["Service"];
  readonly threadDispatch: ThreadCommandExecutor["Service"];
  readonly emit: (
    events: Events,
    command: OrchestrationV2ServerCommand,
  ) => <Event extends OrchestrationV2DomainEvent>(
    event: Omit<Event, "id">,
  ) => Effect.Effect<Event, EEmit>;
  readonly dispatchMessage: (
    command: MessageDispatchCommand,
    events: Events,
    effects: Effects,
  ) => Effect.Effect<unknown, EDispatch>;
  readonly stopReachedRun: (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, EStop>;
  readonly nextTurnItemOrdinal: (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) => Effect.Effect<number, EOrdinal>;
  readonly writeSystemEvents: (
    events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
    effects?: ReadonlyArray<PendingOrchestrationEffectV2>,
    options?: { readonly updateDelegatedCompletionOnly?: boolean },
  ) => Effect.Effect<unknown, EWrite>;
  readonly planDelegatedCompletionDelivery: (input: {
    readonly parentProjection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "messages" | "runs" | "subagents"
    >;
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly task: OrchestrationV2Subagent;
    readonly updatedTask: OrchestrationV2Subagent;
    readonly now: DateTime.Utc;
  }) => Effect.Effect<DelegatedCompletionPlan, EPlan>;
  readonly offerDelegatedCompletionDelivery: (
    threadId: ThreadId,
    parentRunId: RunId,
  ) => Effect.Effect<unknown, EOffer>;
  readonly finalizeAppOwnedSubagentTask: (
    childControls: ProjectionRecords<
      "runs" | "messages" | "subagents" | "providerThreads" | "turnItems"
    >,
    options: {
      readonly task: OrchestrationV2Subagent;
      readonly syncRunId?: RunId;
      readonly requesterThreadId?: ThreadId;
    },
  ) => Effect.Effect<unknown, EFinalize>;
}

/**
 * Stop in the personal agent's window ends the reply only. Its delegated tasks keep running and
 * report back, so Stop neither holds the queue their reports wait in nor stops them.
 */
const stopEndingReplyOnly = <Command extends { readonly type: string }>(
  command: Command,
): Command =>
  command.type === "run.interrupt" &&
  "holdQueue" in command &&
  command.holdQueue === true &&
  "threadId" in command &&
  typeof command.threadId === "string" &&
  isAgentWindowThreadId(command.threadId)
    ? { ...command, holdQueue: false }
    : command;

/**
 * The interrupt `thread.stop` sends in the agent's window while a reply runs: it ends that reply
 * only, as `run.interrupt` does there. With no reply running, Stop is the one on the row of tasks
 * the window waits for, and it stops them, so there is no interrupt here.
 */
export const replyOnlyInterrupt = (
  command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>,
) => {
  if (!isAgentWindowThreadId(command.threadId)) return undefined;
  const reply = runs.findLast(
    (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
  );
  return reply === undefined
    ? undefined
    : ({
        type: "run.interrupt",
        commandId: command.commandId,
        threadId: command.threadId,
        runId: reply.id,
        holdQueue: false,
        ...(command.reason === undefined ? {} : { reason: command.reason }),
      } as const);
};

/**
 * Orchestrator's `dispatch`, with Stop in the agent's window ending the reply only, and nothing of
 * a repository linked to that window (`windowLinks.ts`).
 */
export const endingReplyOnly =
  <Command extends { readonly type: string }, A, E, R>(
    dispatch: (command: Command) => Effect.Effect<A, E, R>,
  ) =>
  (command: Command): Effect.Effect<A, E | OrchestratorDispatchError, R> => {
    const verdict = windowLinkVerdict(command as unknown as OrchestrationV2ServerCommand);
    if (verdict.type === "refuse") {
      const { commandId, type } = command as unknown as OrchestrationV2ServerCommand;
      return Effect.fail(
        new OrchestratorDispatchError({ commandId, commandType: type, cause: WINDOW_LINK_REFUSAL }),
      );
    }
    return dispatch(stopEndingReplyOnly(verdict.command as unknown as Command));
  };

/** Orchestrator's `dispatch`, with the mode of the agent's window fixed (`windowMode.ts`). */
export const fixedWindowMode = (
  projectionStore: Pick<ProjectionStoreV2["Service"], "getThread">,
  managedPolicy: Parameters<typeof makeFixedWindowMode>[0]["managedPolicy"],
) =>
  makeFixedWindowMode({
    managedPolicy,
    storedMode: (threadId) =>
      projectionStore.getThread(threadId).pipe(
        Effect.map((thread) => thread.runtimeMode),
        Effect.orElseSucceed(() => undefined),
      ),
  });

/**
 * An interrupt in the agent's window keeps the results of the tasks the stopped run delegated. A
 * stopped report still drops the results it carried, so Stop does not wake the window again.
 */
export const keepsTaskResults = (
  command: { readonly threadId: ThreadId },
  cohortRunId: RunId,
  stoppedRunId: RunId,
): boolean => cohortRunId === stoppedRunId && isAgentWindowThreadId(command.threadId);

/**
 * Resolves the account a run acts for. Built before `dispatchMessage`, which calls it, so it takes
 * only the projection store.
 */
export const makeActingAccounts = (projectionStore: ProjectionStoreV2["Service"]) => {
  /** Messages whose sender run was read by their caller (resolveActingAccountId). */
  const senderRunResolved = new WeakSet<object>();

  /** Whether a wake brings only results of tasks from before the owner joined their run. */
  const reportsFromBeforeOwner = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run | undefined,
    taskIds: ReadonlyArray<OrchestrationV2Subagent["id"]>,
  ) {
    if (run?.unattended !== false) return false;
    const { subagents } = yield* projectionStore
      .getThreadRecords(threadId, ["subagents"])
      .pipe(
        Effect.orElseSucceed(() => ({ subagents: [] as ReadonlyArray<OrchestrationV2Subagent> })),
      );
    const tasks = subagents.filter((task) => taskIds.includes(task.id));
    return yield* fromBeforeOwner(projectionStore, run, tasks);
  });

  /**
   * The account a new run acts for and the runtime mode it may not exceed. The command's own
   * win; otherwise a continuation takes both from the run it continues and an agent's message from
   * the sending thread's live run, so work a collaborator's run starts stays under its ceiling.
   */
  const resolveActingAccountId = Effect.fn("Orchestrator.resolveActingAccountId")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    // A group chat's delivery goes wherever the account goes, also when the server put it on the
    // command for an owner's run (no account); only the bound thread's own continuations keep
    // `sameThreadBotDeliveryId`, so only they answer the group.
    // A scheduled task's or webhook's message, or work that comes of one, has nobody to ask.
    const unattended =
      command.scheduledTaskId !== undefined || command.unattended === true ? true : undefined;
    const from = (run: OrchestrationV2Run | undefined, sameThread = false, wakes = false) => ({
      unattended: unattended ?? run?.unattended,
      actingAccountId: run?.actingAccountId,
      runtimeModeCeiling: command.runtimeModeCeiling ?? run?.runtimeModeCeiling,
      originBotDeliveryId: command.originBotDeliveryId ?? run?.originBotDeliveryId,
      sameThreadBotDeliveryId:
        command.botDeliveryId ?? (sameThread ? run?.botDeliveryId : undefined),
      // A continuation keeps its run's computer; another thread's message uses this thread's.
      localTarget: command.localTarget ?? (sameThread ? run?.localTarget : undefined),
      // A continuation still answers the client that started its turn; another thread's does not.
      originClientSessionId:
        command.originClientSessionId ?? (sameThread ? run?.originClientSessionId : undefined),
      // A wake-up borrows the client of the turn it comes of, as a continuation of one does.
      inheritedOriginClient: (
        command.originClientSessionId !== undefined
          ? command.inheritedOriginClient === true
          : sameThread && (wakes || run?.inheritedOriginClient === true)
      )
        ? (true as const)
        : undefined,
    });
    if (command.actingAccountId !== undefined) {
      // A command that names no ceiling keeps the one of the same account's live run here, so a
      // continuation it queues (a worktree handoff's) never runs broader than the run that asked.
      const sameAccount = runs.find(
        (run) => isActiveRun(run) && run.actingAccountId === command.actingAccountId,
      );
      return {
        actingAccountId: command.actingAccountId,
        runtimeModeCeiling: command.runtimeModeCeiling ?? sameAccount?.runtimeModeCeiling,
        originBotDeliveryId: command.originBotDeliveryId,
        sameThreadBotDeliveryId: command.botDeliveryId,
        localTarget: command.localTarget,
        unattended,
      };
    }
    const continuedRunId =
      command.restartContinuationOfRunId ??
      command.usageLimitContinuationOfRunId ??
      command.manualContinuationOfRunId ??
      command.steerFollowUpOfRunId ??
      command.delegatedCompletion?.parentRunId;
    if (continuedRunId !== undefined) {
      const continued = runs.find((run) => run.id === continuedRunId);
      const reports =
        command.delegatedCompletion !== undefined &&
        continuedRunId === command.delegatedCompletion.parentRunId
          ? command.delegatedCompletion
          : undefined;
      const identity = from(continued, true, reports !== undefined);
      return reports !== undefined &&
        (yield* reportsFromBeforeOwner(command.threadId, continued, reports.taskIds))
        ? { ...identity, unattended: true }
        : identity;
    }
    // A caller that already read the sender's run passed its account and ceiling on the command.
    if (command.senderThreadId === undefined || senderRunResolved.has(command))
      return from(undefined);
    const sender = yield* projectionStore
      .getThreadRecords(command.senderThreadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
      })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
    const senderRun = sender.runs.find(isActiveRun);
    const identity = from(senderRun);
    // A task the sender delegated borrows its owner turn's client, as the task's first run did.
    const lent = sourceClientFields({
      ...identity,
      originClientSessionId: senderRun?.originClientSessionId,
    });
    return command.originClientSessionId === undefined &&
      lent.originClientSessionId !== undefined &&
      (yield* isOwnTask(command.threadId, command.senderThreadId))
      ? { ...identity, ...lent }
      : identity;
  });

  /** Whether `threadId` is a task `senderThreadId` delegated (`delegate_task`'s child). */
  const isOwnTask = Effect.fnUntraced(function* (threadId: ThreadId, senderThreadId: ThreadId) {
    const thread = yield* projectionStore
      .getThread(threadId)
      .pipe(Effect.orElseSucceed(() => undefined));
    return (
      thread !== undefined &&
      thread.lineage.relationshipToParent === "subagent" &&
      thread.lineage.parentThreadId === senderThreadId &&
      !isProviderNativeSubagentThread(thread)
    );
  });

  /**
   * Who the run an async answer starts acts as: the run that answered (the command's, stamped from
   * the MCP caller) held together with the run that asked, so neither runs broader as the other;
   * and an agent as the author of what it answered.
   */
  const answerIdentity = Effect.fn("Orchestrator.answerIdentity")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>,
    askingRunId: OrchestrationV2Run["id"] | null | undefined,
  ) {
    const asking =
      askingRunId == null
        ? undefined
        : yield* projectionStore
            .getRun(command.threadId, askingRunId)
            .pipe(Effect.orElseSucceed(() => undefined));
    const identity = FwaiFields.narrowedIdentity([command, asking]);
    return {
      ...identity,
      // An agent's answer is not its user's word in that thread.
      ...(command.createdBy === "agent" ? { createdBy: command.createdBy } : {}),
      ...answerClientFields(command, identity),
    };
  });

  return { senderRunResolved, resolveActingAccountId, answerIdentity };
};

export const makeOrchestratorFwai = <
  EEmit,
  EDispatch,
  EStop,
  EOrdinal,
  EWrite,
  EPlan,
  EOffer,
  EFinalize,
>(
  deps: OrchestratorFwaiDeps<EEmit, EDispatch, EStop, EOrdinal, EWrite, EPlan, EOffer, EFinalize>,
) => {
  const {
    projectionStore,
    idAllocator,
    providerAdapters,
    threadDispatch,
    emit,
    dispatchMessage,
    stopReachedRun,
    nextTurnItemOrdinal,
    writeSystemEvents,
    planDelegatedCompletionDelivery,
    offerDelegatedCompletionDelivery,
    finalizeAppOwnedSubagentTask,
  } = deps;

  const mapDispatchError =
    (command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorDispatchError, R> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

  const dispatchThreadShare = Effect.fn("orchestrationV2.dispatch.threadShare")(function* (
    command: ThreadShareCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, [])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const thread = projection.thread;
    const now = yield* DateTime.now;
    const decided =
      thread.deletedAt !== null
        ? Result.fail(THREAD_SHARE_FAILURE.unavailable)
        : decideThreadShareCommand({ thread, command, now });
    if (Result.isFailure(decided)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: decided.failure,
      });
    }
    if (decided.success === thread) return;
    yield* emit(
      events,
      command,
    )({
      type: "thread.shares-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: decided.success,
    });
  });

  // A linked thread takes the task as a queued message; the requester keeps the task record, so
  // completion, wake and task_status route by that record rather than by child lineage.
  const dispatchLinkTaskAssign = Effect.fn("orchestrationV2.dispatch.linkTaskAssign")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "link_task.assign" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const fail = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    if (command.remote !== undefined && command.taskId === undefined) {
      return yield* fail("A task with a remote side needs the requester's task id.");
    }
    const taskId =
      command.taskId ?? idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const emitEvent = emit(events, command);
    const now = yield* DateTime.now;

    // The assignee's half: the task waits in its thread as a queued message.
    let assigneeRun: OrchestrationV2Run | undefined;
    let assigneeTitle: string | null = null;
    let assigneeDriver: OrchestrationV2Subagent["driver"] | undefined;
    if (command.remote !== "assignee") {
      const assigneeThreadId = command.assignee.threadId;
      const assignee = yield* projectionStore
        .getThread(assigneeThreadId)
        .pipe(mapDispatchError(command));
      if (assignee.deletedAt !== null || assignee.archivedAt !== null) {
        return yield* fail(`Thread ${assigneeThreadId} cannot take tasks.`);
      }
      const adapter = yield* providerAdapters.get(assignee.providerInstanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: assignee.providerInstanceId,
              cause,
            }),
        ),
      );
      const messageId = idAllocator.derive.delegatedTaskMessage({ commandId: command.commandId });
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: command.commandId,
          threadId: assigneeThreadId,
          // A remote sender's thread does not exist here, so nothing may point at it.
          ...(command.remote === "requester" ? {} : { senderThreadId: command.requester.threadId }),
          ...(command.runtimeModeCeiling === undefined
            ? {}
            : { runtimeModeCeiling: command.runtimeModeCeiling }),
          ...(command.actingAccountId === undefined
            ? {}
            : { actingAccountId: command.actingAccountId }),
          ...(command.originBotDeliveryId === undefined
            ? {}
            : { originBotDeliveryId: command.originBotDeliveryId }),
          messageId,
          text: command.task,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        },
        events,
        effects,
      );
      const pending = yield* Ref.get(events);
      const runId = pending
        .flatMap((event) =>
          event.type === "message.updated" && event.payload.id === messageId ? [event.payload] : [],
        )
        .at(-1)?.runId;
      const run = pending
        .flatMap((event) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.id === runId
            ? [event.payload]
            : [],
        )
        .at(-1);
      if (run === undefined) {
        return yield* fail(`Thread ${assigneeThreadId} did not create a run for the task.`);
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: assigneeThreadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          ...(command.remote === "requester" ? {} : { delegatedTaskId: taskId }),
          linkTask: {
            taskId,
            linkId: command.link.linkId,
            chainId: command.link.chainId,
            hop: command.link.hop,
            requester: command.requester,
            sender: command.sender,
          },
        },
      });
      assigneeRun = run;
      assigneeTitle = assignee.title;
      assigneeDriver = adapter.driver;
    }
    if (command.remote === "requester") return;

    // The requester's half: the task record that completion, wake and task_status route by.
    const requester = yield* projectionStore
      .getThreadRecords(command.requester.threadId, [
        "runs",
        "nodes",
        "subagents",
        "providerThreads",
        "providerTurns",
        "attempts",
      ])
      .pipe(mapDispatchError(command));
    const requesterNodeId = command.requesterNodeId;
    const requesterRun = requester.runs.find((run) => run.id === command.requesterRunId);
    if (
      requesterNodeId === undefined ||
      requesterRun === undefined ||
      !isActiveRun(requesterRun) ||
      requesterRun.rootNodeId === null ||
      (yield* stopReachedRun(command, command.requester.threadId, requesterRun.id))
    ) {
      return yield* fail(`Requester run ${command.requesterRunId} is not active.`);
    }
    let driver = assigneeDriver;
    if (driver === undefined) {
      const adapter = yield* providerAdapters.get(requesterRun.providerInstanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: requesterRun.providerInstanceId,
              cause,
            }),
        ),
      );
      driver = adapter.driver;
    }
    // A remote assignee has no run here; its environment reports progress by envelope.
    const status: OrchestrationV2Subagent["status"] =
      assigneeRun === undefined
        ? "pending"
        : assigneeRun.status === "queued"
          ? assigneeRun.queueHeld === true
            ? "idle"
            : "pending"
          : "running";
    const childThreadId = assigneeRun === undefined ? null : command.assignee.threadId;
    const providerInstanceId = assigneeRun?.providerInstanceId ?? requesterRun.providerInstanceId;
    const modelSelection = assigneeRun?.modelSelection;
    const title = assigneeTitle ?? command.sender.threadTitle;
    const task: OrchestrationV2Subagent = {
      id: taskId,
      threadId: command.requester.threadId,
      runId: requesterRun.id,
      parentNodeId: requesterNodeId,
      origin: "app_owned",
      createdBy: "agent",
      driver,
      providerInstanceId,
      providerThreadId: assigneeRun?.providerThreadId ?? null,
      childThreadId,
      nativeTaskRef: null,
      prompt: command.task,
      title,
      model: modelSelection?.model ?? null,
      ...(modelSelection === undefined ? {} : { modelSelection }),
      completionWake: "always",
      assignee: command.assignee,
      link: command.link,
      status,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const scope = {
      threadId: command.requester.threadId,
      runId: requesterRun.id,
      nodeId: taskId,
      driver,
      occurredAt: now,
    };
    yield* emitEvent({
      ...scope,
      type: "node.updated",
      payload: {
        id: taskId,
        threadId: command.requester.threadId,
        runId: requesterRun.id,
        parentNodeId: requesterNodeId,
        rootNodeId: requesterRun.rootNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* emitEvent({ ...scope, type: "subagent.updated", payload: task });
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: {
        id: idAllocator.derive.delegatedTaskTurnItem({ commandId: command.commandId }),
        threadId: command.requester.threadId,
        runId: requesterRun.id,
        nodeId: taskId,
        providerThreadId: requesterRun.providerThreadId,
        providerTurnId: providerTurnForRun(requester, requesterRun)?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(requester),
        status,
        title,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskId,
        origin: "app_owned",
        driver,
        providerInstanceId,
        childThreadId,
        prompt: command.task,
        result: null,
      },
    });
  });

  const dispatchLinkTaskMarkStopped = Effect.fn("orchestrationV2.dispatch.linkTaskMarkStopped")(
    function* (
      command: Extract<OrchestrationV2ServerCommand, { readonly type: "link_task.mark-stopped" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { subagents } = yield* projectionStore
        .getThreadRecords(command.requesterThreadId, ["subagents"])
        .pipe(mapDispatchError(command));
      const task = subagents.find((row) => row.id === command.taskId && row.link !== undefined);
      if (task?.link === undefined || task.result !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Link task ${command.taskId} is not running.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.requesterThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...task, link: { ...task.link, stoppedBy: command.stoppedBy }, updatedAt: now },
      });
    },
  );

  // A kept worktree's reason goes where the parent reads the task: its result, or its status line when
  // the task ended without one (a null result still means "no result" to delivery and task_status).
  const dispatchDelegatedWorktreeKept = Effect.fn("orchestrationV2.dispatch.delegatedWorktreeKept")(
    function* (command: WorktreeKeptCommand, events: Events) {
      const { subagents } = yield* projectionStore
        .getThreadRecords(command.threadId, ["subagents"])
        .pipe(mapDispatchError(command));
      const task = subagents.find(
        (row) =>
          row.id === command.taskId &&
          row.origin === "app_owned" &&
          (row.status === "completed" || row.status === "failed" || row.status === "cancelled"),
      );
      if (task === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} has not ended.`,
        });
      }
      const note = `Worktree kept: ${command.reason}`;
      if (task.result?.endsWith(note) === true || task.progress === note) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} already notes its kept worktree.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: {
          ...task,
          ...(task.result === null ? { progress: note } : { result: `${task.result}\n\n${note}` }),
          updatedAt: now,
        },
      });
    },
  );

  const dispatchReplyCompleted = Effect.fn("orchestrationV2.dispatch.replyCompleted")(function* (
    command: ReplyCompletedCommand,
    events: Events,
  ) {
    const { messageId, runId, text, threadId } = command;
    const projection = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "messages", "turnItems"], {
        runIds: [runId],
        messageRoles: ["assistant"],
        messageRunIds: [runId],
        turnItemRunId: runId,
        turnItemTypes: ["assistant_message"],
      })
      .pipe(mapDispatchError(command));
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (run === undefined || run.status !== "completed") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${runId} has not completed.`,
      });
    }
    const now = yield* DateTime.now;
    const message = projection.messages.find(({ id }) => id === messageId);
    const item = projection.turnItems.find(
      (entry) => entry.type === "assistant_message" && entry.messageId === messageId,
    );
    const nodeId = message?.nodeId ?? run.rootNodeId;
    const scope = {
      threadId,
      runId,
      ...(nodeId === null ? {} : { nodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
    };
    const emitEvent = emit(events, command);
    yield* emitEvent({
      ...scope,
      type: "message.updated",
      payload: {
        ...(message ?? {
          id: messageId,
          threadId,
          runId,
          nodeId,
          role: "assistant" as const,
          attachments: [],
          createdBy: "agent" as const,
          creationSource: "provider" as const,
          createdAt: now,
        }),
        text,
        streaming: false,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...(item?.type === "assistant_message"
          ? item
          : {
              id: idAllocator.derive.runSignalTurnItem({ runId, signal: "fwai-asked" }),
              threadId,
              runId,
              nodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: yield* nextTurnItemOrdinal(projection),
              status: "completed" as const,
              title: null,
              startedAt: now,
              completedAt: now,
              type: "assistant_message" as const,
              messageId,
            }),
        text,
        streaming: false,
        updatedAt: now,
      },
    });
  });

  const dispatchScheduledTaskEmptyRun = Effect.fn("orchestrationV2.dispatch.scheduledTaskEmptyRun")(
    function* (command: ScheduledTaskEmptyRunCommand, events: Events) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "turnItems"], {
          runIds: [command.runId],
          turnItemRunId: command.runId,
          turnItemTypes: ["system_notice", "error"],
        })
        .pipe(mapDispatchError(command));
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      const itemId = idAllocator.derive.runSignalTurnItem({
        runId: command.runId,
        signal: `fwai-empty-run:${command.outcome}`,
      });
      const refusal =
        run === undefined || run.status !== "completed"
          ? `Run ${command.runId} has not completed.`
          : projection.turnItems.some((item) => item.id === itemId)
            ? `Run ${command.runId} is already noted.`
            : null;
      if (refusal !== null || run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: refusal,
        });
      }
      const now = yield* DateTime.now;
      const scope = {
        threadId: command.threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
      };
      const base = {
        id: itemId,
        threadId: command.threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const emitEvent = emit(events, command);
      if (command.outcome === "retrying") {
        yield* emitEvent({
          ...scope,
          type: "turn-item.updated",
          payload: {
            ...base,
            type: "system_notice",
            status: "completed",
            level: "info",
            title: "Retrying once",
            message: command.message,
          },
        });
        return;
      }
      yield* emitEvent({
        ...scope,
        type: "turn-item.updated",
        payload: {
          ...base,
          type: "error",
          status: "failed",
          title: "Run did nothing",
          failure: {
            class: "unknown",
            message: command.message,
            code: "fwai_webhook_empty_run",
            retryable: false,
          },
        },
      });
      yield* emitEvent({
        ...scope,
        type: "run.updated",
        payload: { ...run, status: "failed" },
      });
    },
  );

  /** Callers hold the requester's dispatch lock, as for a child's parent. */
  const finalizeLinkTask = Effect.fn("Orchestrator.finalizeLinkTask")(function* (
    assigneeThreadId: ThreadId,
    runId: RunId,
  ) {
    const assignee = yield* projectionStore.getThreadRecords(
      assigneeThreadId,
      [
        "runs",
        "messages",
        "subagents",
        "providerThreads",
        "providerTurns",
        "attempts",
        "turnItems",
      ],
      { messageRoles: ["user"] },
    );
    const linkTask = assignee.runs.find((run) => run.id === runId)?.linkTask;
    if (linkTask === undefined) return;
    const { subagents } = yield* projectionStore.getThreadRecords(linkTask.requester.threadId, [
      "subagents",
    ]);
    const task = subagents.find((row) => row.id === linkTask.taskId);
    if (task === undefined || task.result !== null) return;
    yield* finalizeAppOwnedSubagentTask(assignee, {
      task,
      syncRunId: runId,
      requesterThreadId: linkTask.requester.threadId,
    });
  });

  /**
   * A task whose assignee runs in another environment: its progress and result arrive by
   * envelope. Callers hold the requester's dispatch lock.
   */
  const applyRemoteLinkUpdate = Effect.fn("Orchestrator.applyRemoteLinkUpdate")(function* (
    requesterThreadId: ThreadId,
    taskId: NodeId,
    update: RemoteLinkTaskUpdate,
  ) {
    const parentProjection = yield* projectionStore.getThreadRecords(
      requesterThreadId,
      ["runs", "messages", "subagents", "providerTurns", "nodes", "turnItems"],
      { turnItemTypes: ["subagent"], messageRoles: ["user"] },
    );
    const task = parentProjection.subagents.find(
      (candidate) => candidate.id === taskId && candidate.link !== undefined,
    );
    if (task?.link === undefined || task.result !== null) return;
    const now = yield* DateTime.now;
    const parentNode = parentProjection.nodes.find((candidate) => candidate.id === task.id);
    const parentTurnItem = parentProjection.turnItems.find(
      (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
    );
    const scope = {
      threadId: requesterThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
    };
    if (update.type === "state") {
      const status: OrchestrationV2Subagent["status"] =
        update.state === "running" ? "running" : update.state === "queued" ? "pending" : "waiting";
      const { remoteState: _previous, ...link } = task.link;
      const remoteState =
        update.state === "running" || update.state === "queued" ? undefined : update.state;
      const nextLink = remoteState === undefined ? link : { ...link, remoteState };
      if (task.status === status && task.link.remoteState === remoteState) return;
      yield* writeSystemEvents([
        {
          ...scope,
          type: "subagent.updated",
          payload: { ...task, status, link: nextLink, updatedAt: now },
        },
        ...(parentNode === undefined
          ? []
          : [{ ...scope, type: "node.updated" as const, payload: { ...parentNode, status } }]),
        ...(parentTurnItem === undefined
          ? []
          : [
              {
                ...scope,
                type: "turn-item.updated" as const,
                payload: { ...parentTurnItem, status, updatedAt: now },
              },
            ]),
      ]);
      return;
    }
    const stoppedBy = task.link.stoppedBy;
    const terminalStatus: OrchestrationV2Subagent["status"] =
      stoppedBy !== undefined || update.outcome === "stopped"
        ? "cancelled"
        : update.outcome === "completed"
          ? "completed"
          : update.outcome === "failed"
            ? "failed"
            : "interrupted";
    const text =
      stoppedBy !== undefined
        ? `Stopped by ${stoppedBy}.`
        : update.outcome === "stopped"
          ? `Stopped by ${update.stoppedBy ?? "the other side"}.`
          : update.text;
    const { remoteState: _previous, ...link } = task.link;
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      link,
      status: terminalStatus,
      result: text,
      completedAt: now,
      updatedAt: now,
    };
    const parentRun =
      task.runId === null
        ? undefined
        : parentProjection.runs.find((candidate) => candidate.id === task.runId);
    const completionPlan = yield* planDelegatedCompletionDelivery({
      parentProjection,
      parentRun,
      task,
      updatedTask,
      now,
    });
    yield* writeSystemEvents(
      [
        { ...scope, type: "subagent.updated", payload: completionPlan.task },
        ...(completionPlan.parentRun === undefined
          ? []
          : [
              {
                type: "run.updated" as const,
                threadId: requesterThreadId,
                runId: completionPlan.parentRun.id,
                ...(completionPlan.parentRun.rootNodeId === null
                  ? {}
                  : { nodeId: completionPlan.parentRun.rootNodeId }),
                providerInstanceId: completionPlan.parentRun.providerInstanceId,
                occurredAt: now,
                payload: completionPlan.parentRun,
              },
            ]),
        ...(completionPlan.message === undefined
          ? []
          : [
              {
                type: "message.updated" as const,
                threadId: requesterThreadId,
                ...(completionPlan.message.runId === null
                  ? {}
                  : { runId: completionPlan.message.runId }),
                ...(completionPlan.message.nodeId === null
                  ? {}
                  : { nodeId: completionPlan.message.nodeId }),
                providerInstanceId:
                  completionPlan.parentRun?.providerInstanceId ??
                  parentProjection.thread.providerInstanceId,
                occurredAt: now,
                payload: completionPlan.message,
              },
            ]),
        ...(parentNode === undefined
          ? []
          : [
              {
                ...scope,
                type: "node.updated" as const,
                payload: { ...parentNode, status: terminalStatus, completedAt: now },
              },
            ]),
        ...(parentTurnItem === undefined
          ? []
          : [
              {
                ...scope,
                type: "turn-item.updated" as const,
                payload: {
                  ...parentTurnItem,
                  status: terminalStatus,
                  result: text,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ]),
      ],
      [],
      { updateDelegatedCompletionOnly: true },
    );
    if (completionPlan.offer && completionPlan.parentRun !== undefined) {
      yield* offerDelegatedCompletionDelivery(requesterThreadId, completionPlan.parentRun.id);
    }
  });

  const dispatch = (command: FwaiDispatchCommand, events: Events, effects: Effects) => {
    switch (command.type) {
      case "thread.share.grant":
      case "thread.share.revoke":
      case "thread.share.status.set":
        return dispatchThreadShare(command, events);
      case "link_task.assign":
        return dispatchLinkTaskAssign(command, events, effects);
      case "link_task.mark-stopped":
        return dispatchLinkTaskMarkStopped(command, events);
      case "delegated_task.worktree-kept":
        return dispatchDelegatedWorktreeKept(command, events);
      case "scheduled_task.empty-run":
        return dispatchScheduledTaskEmptyRun(command, events);
      case "agent_window.reply-completed":
        return dispatchReplyCompleted(command, events);
    }
  };

  /**
   * The locks a link task assignment takes, or undefined for any other command. Only this
   * environment's side is written; a local assignment writes both threads.
   */
  const withLinkTaskLocks = <A, E, R>(
    command: OrchestrationV2ServerCommand,
    dispatchWithReceipt: (command: OrchestrationV2ServerCommand) => Effect.Effect<A, E, R>,
  ) => {
    if (command.type !== "link_task.assign") return undefined;
    if (command.remote !== undefined) {
      return threadDispatch.withLock(
        command.remote === "requester" ? command.assignee.threadId : command.requester.threadId,
        dispatchWithReceipt(command),
      );
    }
    // Locks go in id order: two peers assigning to each other at once would otherwise each hold
    // one lock and wait for the other.
    const [first, second] = [command.requester.threadId, command.assignee.threadId].toSorted();
    if (first === second) {
      return Effect.fail(
        new OrchestratorDispatchError({ commandId: command.commandId, commandType: command.type }),
      );
    }
    return threadDispatch.withLock(
      first!,
      threadDispatch.withLock(second!, dispatchWithReceipt(command)),
    );
  };

  /**
   * After a run ends: a linked thread's run returns its result to the requester instead of a
   * delegated parent. True when the run was a link task, so the caller skips the parent update.
   */
  const finalizeLinkTaskRun = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    if (run.linkTask === undefined) return false;
    // A remote requester's result goes back by envelope; LinkService sends it.
    if (run.linkTask.sender.remote === undefined) {
      yield* threadDispatch.withLock(
        run.linkTask.requester.threadId,
        finalizeLinkTask(threadId, run.id),
      );
    }
    return true;
  });

  const service: FwaiOrchestratorV2Shape = {
    applyRemoteLinkUpdate: Effect.fn("OrchestratorV2.applyRemoteLinkUpdate")(
      function (requesterThreadId, taskId, update) {
        return threadDispatch.withLock(
          requesterThreadId,
          applyRemoteLinkUpdate(requesterThreadId, taskId, update),
        );
      },
      (effect, requesterThreadId) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: requesterThreadId, cause }),
          ),
        ),
    ),
    finalizeLinkTask: Effect.fn("OrchestratorV2.finalizeLinkTask")(
      function (requesterThreadId, assigneeThreadId, runId) {
        return threadDispatch.withLock(
          requesterThreadId,
          finalizeLinkTask(assigneeThreadId, runId),
        );
      },
      (effect, requesterThreadId) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: requesterThreadId, cause }),
          ),
        ),
    ),
  };

  /** A queued message may steer only a run acting for the same account. */
  const refuseSteerAcrossAccounts = (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-message.promote-to-steer" }>,
    queuedRun: OrchestrationV2Run,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) => {
    const cause = FwaiFields.steerRefusal(queuedRun, command.targetRunId, runs);
    return cause === undefined
      ? Effect.void
      : Effect.fail(
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
        );
  };

  /**
   * Whether Stop dropped the task reports steered into `runId` that it had not read. The agent's
   * window keeps them: they go back to the cohort that delivers them, as when no Stop came.
   */
  const stopDroppedReports = (threadId: ThreadId, runId: RunId) =>
    isAgentWindowThreadId(threadId)
      ? Effect.succeed(false)
      : projectionStore.hasRunInterruptRequest(threadId, runId);

  /**
   * Before a stopped run in the agent's window offers its steered reports again, waits for steers
   * the interrupt overtook: one that rejects later would otherwise follow the report into its new
   * run and deliver it twice. Called outside the thread lock, which a settling steer takes. A
   * failed read skips the wait rather than the rest of the run-ended reaction.
   */
  const awaitStoppedRunSteers = Effect.fn("OrchestratorFwai.awaitStoppedRunSteers")(
    function* (
      threadId: ThreadId,
      runId: RunId,
      awaitSteers: (threadId: ThreadId) => Effect.Effect<void>,
    ) {
      if (!isAgentWindowThreadId(threadId)) return;
      if (!(yield* projectionStore.hasRunInterruptRequest(threadId, runId))) return;
      const quiescence = yield* Quiescence.Quiescence;
      // A steer settles when the provider answers it, not through the server's own work.
      yield* quiescence.waiting(awaitSteers(threadId));
    },
    (effect) => Effect.ignore(effect),
  );

  /**
   * After a stopped run in the agent's window ends, the task reports steered into it that it never
   * took are offered again, so they wake the window. Upstream drops them, as Stop ended the cohort.
   */
  const offerStoppedRunReports = Effect.fn("OrchestratorFwai.offerStoppedRunReports")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (!isAgentWindowThreadId(threadId)) return;
    if (!(yield* projectionStore.hasRunInterruptRequest(threadId, runId))) return;
    const { runs, messages } = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages"],
      { runIds: [runId], messageRunIds: [runId], messageRoles: ["user"] },
    );
    const run = runs.find((candidate) => candidate.id === runId);
    const parentRunIds = new Set(
      messages.flatMap((message) =>
        message.delegatedCompletion === undefined || message.id === run?.userMessageId
          ? []
          : [message.delegatedCompletion.parentRunId],
      ),
    );
    for (const parentRunId of parentRunIds) {
      yield* offerDelegatedCompletionDelivery(threadId, parentRunId);
    }
  });

  return {
    refuseSteerAcrossAccounts,
    stopDroppedReports,
    awaitStoppedRunSteers,
    offerStoppedRunReports,
    dispatch,
    withLinkTaskLocks,
    finalizeLinkTaskRun,
    service,
  };
};
