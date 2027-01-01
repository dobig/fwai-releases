// fwai: a server wake that comes of an owner turn borrows that turn's client (a delegated task's
// question, an answered link card, a failed move, a message to the owner's own task, the report of
// a thread the personal agent's window opened), and the provider's wake-up after it still does; a
// colleague's, group chat's or unattended turn lends none and stays theirs.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads this package's own sources.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads this package's own sources.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as FwaiClientActions from "../../fwai/clientActions/FwaiClientActions.ts";
import { callerRunFields } from "../../mcp/fwai/callerRun.ts";
import { requestOriginClient } from "../../mcp/fwai/currentClient/originClient.ts";
import { borrowsClient } from "../../mcp/fwai/modeGate.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { handoffWakeFields } from "../../peer/handoff/fwaiHandoffWake.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { openedThreadReport } from "../../personalAgent/agentOpenedThreadReport.ts";
import * as ProjectionReplay from "../../../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapter.ts";
import * as DelegatedTaskQuestionReactor from "../DelegatedTaskQuestionReactor.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const phone = "session-phone";

const idleAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("these tests do not run provider sessions"),
};

const harness = (name: string) => {
  const database = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerSingle(idleAdapter),
      { databaseLayer: database, runEffectWorker: false },
    ),
    ProjectionReplay.layer.pipe(
      Layer.provide(
        Layer.merge(
          EventStore.layerFromOrchestrationEventStore.pipe(
            Layer.provide(RuntimeLayer.layerEventInfrastructure),
          ),
          ProjectionStore.layer,
        ),
      ),
      Layer.provide(database),
    ),
  ).pipe(Layer.provide(NodeCrypto.layer));
};

/** Who the owner's turn is: their own, or a colleague's, group chat's or scheduled one. */
const sources = {
  "the owner's": {},
  "a colleague's": { actingAccountId: "colleague" },
  "a group chat request's": { originBotDeliveryId: "delivery-1" },
  "an unattended": { unattended: true },
} as const;
type Source = (typeof sources)[keyof typeof sources];

const createThread = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:wake-source"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

const write = (threadId: ThreadId, run: OrchestrationV2Run, key: string) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`evt:wake-source:${run.id}:${key}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: run.requestedAt,
          payload: run,
        },
      ],
    }),
  );

const runsOf = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.getThreadProjection(threadId),
  ).pipe(Effect.map(({ runs }) => runs.toSorted((left, right) => left.ordinal - right.ordinal)));

/** A thread whose first turn, sent from the phone, is running as `source`. */
const runningTurn = Effect.fnUntraced(function* (threadId: ThreadId, source: Source) {
  yield* createThread(threadId);
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`first:${threadId}`),
    threadId,
    messageId: MessageId.make(`first:${threadId}`),
    text: "Go.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
    originClientSessionId: phone,
  });
  const [run] = yield* runsOf(threadId);
  const now = yield* DateTime.now;
  // Even a turn that somehow held a client lends none unless it is the owner's own.
  const running = { ...run!, ...source, status: "running", startedAt: now } as OrchestrationV2Run;
  yield* write(threadId, running, "running");
  return running;
});

/** The thread's next new run, once `start` has run, then started and ended. */
const nextRun = <A, E, R>(threadId: ThreadId, start: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const created = yield* (yield* Orchestrator.OrchestratorV2).streamDomainEvents.pipe(
      Stream.filter(
        (event): event is Extract<OrchestrationV2DomainEvent, { type: "run.created" }> =>
          event.type === "run.created" && event.threadId === threadId,
      ),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* start;
    return Option.getOrThrow(yield* Fiber.join(created)).payload;
  });

/** Ends every run of the thread, as if each had run, so the next wake starts a run of its own. */
const settle = Effect.fnUntraced(function* (threadId: ThreadId) {
  const now = yield* DateTime.now;
  for (const run of yield* runsOf(threadId)) {
    yield* write(
      threadId,
      { ...run, status: "completed", startedAt: run.startedAt ?? now, completedAt: now },
      "settled",
    );
  }
});

/** The provider's background command finishes and wakes the agent without a message. */
const backgroundWake = (threadId: ThreadId, run: OrchestrationV2Run) =>
  Effect.flatMap(ProviderContinuationRequests.ProviderContinuationRequests, (requests) =>
    requests.offer({
      threadId,
      providerThreadId: run.providerThreadId!,
      driver,
      detail: "Command 'gh pr checks' finished.",
      delivery: "message_text",
    }),
  );

const assertClient = (run: OrchestrationV2Run, source: Source) => {
  if (Object.keys(source).length === 0) {
    assert.strictEqual(run.originClientSessionId, phone);
    assert.isTrue(run.inheritedOriginClient);
    return;
  }
  assert.notProperty(run, "originClientSessionId");
  assert.notProperty(run, "inheritedOriginClient");
  // Never the owner's: it keeps the source's account, request or mark.
  assert.deepInclude(run, source);
};

const delegate = Effect.fnUntraced(function* (
  parentThreadId: ThreadId,
  parent: OrchestrationV2Run,
) {
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "delegated_task.request",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make(`delegate:${parentThreadId}`),
    parentThreadId,
    parentRunId: parent.id,
    parentNodeId: parent.rootNodeId!,
    task: "Research the sources.",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
  });
  const task = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(parentThreadId))
    .subagents[0]!;
  return { task, childThreadId: task.childThreadId! };
});

it.effect.each(Object.entries(sources))(
  "a delegated task's question wakes %s turn's thread with its client, or none",
  ([name, source]) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make(`thread:question-wake:${name}`);
      const parent = yield* runningTurn(parentThreadId, source);
      const { childThreadId } = yield* delegate(parentThreadId, parent);
      const [childRun] = yield* runsOf(childThreadId);
      const now = yield* DateTime.now;
      const asked: OrchestrationV2DomainEvent = {
        id: EventId.make(`${childThreadId}:question-event`),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: childRun!.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`${childThreadId}:question`),
          nodeId: childRun!.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      } as OrchestrationV2DomainEvent;
      yield* (yield* EventSink.EventSinkV2).write({ events: [asked] });
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.pipe(
        Effect.provide(DelegatedTaskQuestionReactor.layer),
      );
      const woken = yield* nextRun(parentThreadId, reactor.handle(asked));
      assertClient(woken, source);
    }).pipe(Effect.provide(harness(`question-wake-${name}`)), Effect.scoped),
);

const linkCard = (threadId: ThreadId, run: OrchestrationV2Run, answer?: object) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "link_request.record",
      commandId: CommandId.make(`link:${threadId}:${answer === undefined ? "ask" : "answer"}`),
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId!,
      turnItemId: TurnItemId.make(`link-card:${threadId}`),
      reason: "Delegate to the box.",
      hint: "Box",
      linkStatus: "pending",
      ...answer,
    }),
  );

it.effect.each(Object.entries(sources))(
  "an answered link card wakes %s turn with its client, or none, and so does the wake-up after it",
  ([name, source]) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:link-wake:${name}`);
      const run = yield* runningTurn(threadId, source);
      yield* linkCard(threadId, run);
      const woken = yield* nextRun(
        threadId,
        linkCard(threadId, run, {
          linkStatus: "declined",
          wake: {
            messageId: MessageId.make(`link-wake:${threadId}`),
            text: "The user declined.",
            notification: {
              source: { kind: "background_task" },
              outcome: "cancelled",
              summary: "Declined",
            },
          },
        }),
      );
      assertClient(woken, source);
      if (Object.keys(source).length > 0) return;
      yield* settle(threadId);
      const after = yield* nextRun(threadId, backgroundWake(threadId, woken));
      assert.strictEqual(after.originClientSessionId, phone);
      assert.isTrue(after.inheritedOriginClient);
    }).pipe(Effect.provide(harness(`link-wake-${name}`)), Effect.scoped),
);

/** The calling run's message to `threadId`, as `t3_thread_send` sends it. */
const threadSend = (
  threadId: ThreadId,
  senderThreadId: ThreadId,
  fields: Partial<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> = {},
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${JSON.stringify(fields)}`),
      threadId,
      senderThreadId,
      messageId: MessageId.make(`send:${threadId}:${JSON.stringify(fields)}`),
      text: "Check the second source too.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
      ...fields,
    }),
  );

it.effect.each(Object.entries(sources))(
  "a message from %s turn to its own task starts the task's run with its client, or none",
  ([name, source]) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make(`thread:task-send:${name}`);
      const parent = yield* runningTurn(parentThreadId, source);
      const { childThreadId } = yield* delegate(parentThreadId, parent);
      yield* settle(childThreadId);
      // `callerRunOf` names the calling run's account and request on the command.
      const sent = yield* nextRun(childThreadId, threadSend(childThreadId, parentThreadId, source));
      assertClient(sent, source);
    }).pipe(Effect.provide(harness(`task-send-${name}`)), Effect.scoped),
);

it.effect("a message from the owner's turn to a thread it did not delegate lends no client", () =>
  Effect.gen(function* () {
    const senderThreadId = ThreadId.make("thread:task-send:sender");
    const otherThreadId = ThreadId.make("thread:task-send:other");
    yield* runningTurn(senderThreadId, {});
    yield* createThread(otherThreadId);
    const sent = yield* nextRun(otherThreadId, threadSend(otherThreadId, senderThreadId));
    assert.notProperty(sent, "originClientSessionId");
    assert.notProperty(sent, "inheritedOriginClient");
  }).pipe(Effect.provide(harness("task-send-other")), Effect.scoped),
);

it.effect.each(Object.entries(sources))(
  "a failed move wakes %s turn that asked for it with its client, or none",
  ([name, source]) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:move-wake:${name}`);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const run = yield* runningTurn(threadId, source);
      const turnItemId = TurnItemId.make(`move-card:${threadId}`);
      yield* orchestrator.dispatch({
        type: "handoff_request.record",
        commandId: CommandId.make(`move:${threadId}`),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        turnItemId,
        handoffStatus: "pending",
      });
      // The user accepted the move, which then failed (ThreadHandoff's `failMove`).
      const card = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.id === turnItemId,
      )!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make(`evt:move-card:${threadId}:accepted`),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: run.requestedAt,
            payload: { ...card, acceptedHandoffId: "handoff-1", failure: "No space left." },
          } as OrchestrationV2DomainEvent,
        ],
      });
      yield* settle(threadId);
      const fields = yield* handoffWakeFields(orchestrator, threadId, "handoff-1");
      const woken = yield* nextRun(
        threadId,
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`move-failed:${threadId}`),
          threadId,
          messageId: MessageId.make(`message:handoff-failed:${threadId}`),
          text: "The move failed.",
          notification: {
            source: { kind: "background_task" },
            outcome: "failed",
            summary: "Could not move",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          ...fields,
        }),
      );
      assertClient(woken, source);
      // A move no card asked for wakes as before: with no client.
      assert.deepStrictEqual(yield* handoffWakeFields(orchestrator, threadId, "handoff-2"), {});
    }).pipe(Effect.provide(harness(`move-wake-${name}`)), Effect.scoped),
);

it.effect(
  "a run's older snapshot written after a steer keeps the steer's client, rebuilt too",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:steered-snapshot");
      const started = yield* runningTurn(threadId, {});
      const snapshot = { ...started, originClientSessionId: "session-laptop" };
      yield* write(threadId, snapshot, "started");
      yield* write(
        threadId,
        {
          ...snapshot,
          originClientSessionId: phone,
          inheritedOriginClient: true,
          originClientSteerCount: 1,
        },
        "steered",
      );
      // The run's end, written from its turn-start snapshot.
      yield* write(
        threadId,
        { ...snapshot, status: "completed", completedAt: started.requestedAt },
        "ended",
      );
      const expected = {
        originClientSessionId: phone,
        inheritedOriginClient: true,
        originClientSteerCount: 1,
      };
      assert.deepInclude((yield* runsOf(threadId))[0], { status: "completed", ...expected });
      assert.isTrue((yield* (yield* ProjectionReplay.ProjectionReplay).rebuild).valid);
      assert.deepInclude((yield* runsOf(threadId))[0], { status: "completed", ...expected });
    }).pipe(Effect.provide(harness("steered-snapshot")), Effect.scoped),
);

/**
 * `fwai_chat_send` from the thread's latest run, as `/mcp` auth reads it: it reaches the phone, and
 * the borrowed client still asks the owner first.
 */
const chatSendFrom = Effect.fn("chatSendFrom")(
  function* (threadId: ThreadId) {
    const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
    const thread = {
      threadId,
      providerSessionId: "wake-source-client",
      providerInstanceId: instanceId,
    };
    const { fwaiRun } = yield* callerRunFields(
      {
        projections: Option.some({
          getThreadRecords: () => Effect.succeed({ ...projection, turnItems: [] }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        sql: Option.none(),
      },
      { thread, issuedAt: 0 },
    );
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("environment-wake-source"),
      requestNamespace: "wake-source-client",
      thread,
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
      fwaiRun,
    };
    const sent: Array<string> = [];
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const session = { sessionId: AuthSessionId.make(phone) };
    const requests = yield* actions.connect(session, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) => {
      if (request.request.action === "chat") sent.push(request.request.chat.tool);
      return actions.respond(session, {
        requestId: request.requestId,
        outcome: { type: "ok", result: { action: "chat", result: {} } },
      });
    }).pipe(Effect.forkScoped);
    yield* requestOriginClient({
      action: "chat",
      chat: { tool: "send", input: { action: "send", conversationId: "c-1", body: "Fixed." } },
    }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
    assert.deepStrictEqual(sent, ["send"]);
    assert.isTrue(borrowsClient(scope));
  },
  Effect.scoped,
  Effect.provide(FwaiClientActions.layer.pipe(Layer.provide(NodeCrypto.layer))),
);

const windowOf = (name: string) =>
  ThreadId.make(`personal-agent-${name}-0b6f7a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b`);

/** The owner's next message in the window, from another client, and its turn's end. */
const speakFromLaptop = Effect.fnUntraced(function* (windowId: ThreadId) {
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`laptop:${windowId}`),
    threadId: windowId,
    messageId: MessageId.make(`laptop:${windowId}`),
    text: "Something else.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
    originClientSessionId: "session-laptop",
  });
  const later = (yield* runsOf(windowId)).at(-1)!;
  assert.strictEqual(later.originClientSessionId, "session-laptop");
  const now = yield* DateTime.now;
  yield* write(
    windowId,
    { ...later, status: "completed", startedAt: now, completedAt: now },
    "laptop-ended",
  );
});

it.effect.each(Object.entries(sources))(
  "a thread %s window turn opened reports back with that turn's client, or none",
  ([name, source]) =>
    Effect.gen(function* () {
      const windowId = windowOf(`opened-${name.replaceAll(/\W/g, "")}`);
      const opener = yield* runningTurn(windowId, source);
      yield* settle(windowId);
      // The owner went on from the laptop: the report still goes to the turn that opened it.
      yield* speakFromLaptop(windowId);
      const opened = ThreadId.make(`thread:opened:${windowId}`);
      yield* runningTurn(opened, {});
      yield* settle(opened);
      const report = openedThreadReport({
        windowId,
        opener,
        run: (yield* runsOf(opened))[0]!,
        link: `t3-thread://v2/env/${opened}`,
        title: "Fix the build",
      });
      assert.isNotNull(report);
      const woken = yield* nextRun(
        windowId,
        Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
          orchestrator.dispatch(report!),
        ),
      );
      assertClient(woken, source);
      if (Object.keys(source).length > 0) return;
      const now = yield* DateTime.now;
      yield* write(windowId, { ...woken, status: "running", startedAt: now }, "report-running");
      yield* chatSendFrom(windowId);
    }).pipe(Effect.provide(harness(`opened-report-${name}`)), Effect.scoped),
);

const ENTRY = /\btype: "message\.dispatch"(?:,| as const)|\.sendToThread\(/g;
type Decision = `borrows: ${string}` | `own: ${string}` | `none: ${string}`;
const SENDER_RULE =
  "borrows: the sender's owner turn lends it to its own task only (resolveActingAccountId)";

/**
 * Every place the server dispatches a message, in source order per file, and whether the run it
 * starts borrows the client of the turn it comes of. A new one fails here until it says which.
 */
const DISPATCHES: Record<string, ReadonlyArray<Decision>> = {
  "chatBot/ChatBotService.ts": [
    "none: a group chat's delivery runs for the group",
    "none: a group chat's delivery runs for the group",
  ],
  "fwai/plugins/FwaiPluginThreads.ts": ["none: a plugin's message comes from no client"],
  "mcp/fwai/threadToolActions.ts": [SENDER_RULE],
  "mcp/OrchestratorMcpService.ts": [
    "none: a thread the agent creates is its own, not the caller's turn",
    SENDER_RULE,
  ],
  "mcp/toolkits/attachment/handlers.ts": [SENDER_RULE],
  "mcp/toolkits/orchestrator/handlers.ts": [SENDER_RULE],
  "mcp/toolkits/project/handlers.ts": ["borrows: callerWakeFields, the launching turn's"],
  "orchestration-v2/DelegatedTaskQuestionReactor.ts": [
    "borrows: parentRunWakeFields, the run that delegated the task",
  ],
  "orchestration-v2/EffectWorker.ts": ["borrows: a steer's follow-up continues the steered run"],
  "orchestration-v2/fwai/OrchestratorFwai.ts": [
    "none: a linked thread's task acts for its requester",
  ],
  "orchestration-v2/fwai/taskApprovalWake.ts": [
    "none: a colleague's work asks for permission; what it asks comes from them",
    "borrows: parentRunWakeFields, the window's turn that delegated the task or opened the thread",
  ],
  "orchestration-v2/IdleCompactionService.ts": ["none: a maintenance /compact, not a turn of work"],
  "orchestration-v2/Orchestrator.ts": [
    "borrows: continuationFields, the run that asked for the worktree handoff",
    "own: a launch's first message, from its own client or none",
    "borrows: a steer's follow-up continues the steered run",
    "borrows: watchWakeFields, the turn that started the watch",
    "borrows: delegatedRunFields, the run that delegated the task",
    "borrows: wakeSourceFields, the run whose link card was answered",
    "own: the client the owner answered in (answerIdentity), lent to a turn it joins",
  ],
  "orchestration-v2/ProviderContinuationService.ts": [
    "borrows: a task's completion continues the run that delegated it",
    "borrows: wakeFields, the latest turn on the provider thread",
  ],
  "orchestration-v2/RestartContinuation.ts": ["borrows: continues the restarted run"],
  "orchestration-v2/ThreadImportService.ts": ["none: a moved thread starts here from no client"],
  "orchestration-v2/ThreadLaunchService.ts": ["own: a launch's first message, from its own client"],
  "orchestration-v2/ThreadManagementService.ts": [SENDER_RULE],
  "orchestration-v2/ThreadMessageIntake.ts": [SENDER_RULE],
  "orchestration-v2/usageLimitRecovery.ts": ["borrows: continues the run a usage limit stopped"],
  "peer/handoff/ThreadHandoff.ts": ["borrows: handoffWakeFields, the run that asked for the move"],
  "personalAgent/agentOpenedThreadReport.ts": [
    "borrows: openedThreadReport, the window's turn that opened the thread",
  ],
  "personalAgent/agentWindowReminderCommand.ts": [
    "none: a reminder joins the running turn and keeps that turn's client",
  ],
  "personalAgent/jobs/JobMemory.ts": ["none: asked by the server, once, when jobs are switched on"],
  "personalAgent/jobs/JobService.ts": [
    "none: jobs nobody is on, of several turns; it acts as those turns held together",
    "own: the client the owner answered in, or none when it is sent again after a crash",
    "none: a notice of what the owner asked in the job list; it acts as the job's own turns",
    "none: an undone job's owner goes on; it acts as the job's own turns",
    "own: the client the owner wrote in, to the job's owner",
  ],
  "personalAgent/PersonalAgentService.ts": [
    "none: a colleague's request, or their answer; its words come from them",
  ],
  "scheduledTasks/ScheduledTaskService.ts": ["none: a scheduled task's run is unattended"],
  "workflows/WorkflowAgentThreads.ts": ["none: a workflow's step comes from no client"],
};

it("every message the server dispatches says whether it borrows its source turn's client", () => {
  const root = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
  const found: Record<string, number> = {};
  for (const file of NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || /\.(test|story|testkit|browser\.test)\.ts$/.test(file)) continue;
    const count = NodeFS.readFileSync(NodePath.join(root, file), "utf8").match(ENTRY)?.length ?? 0;
    if (count > 0) found[file.split(NodePath.sep).join("/")] = count;
  }
  assert.deepStrictEqual(
    found,
    Object.fromEntries(Object.entries(DISPATCHES).map(([file, entries]) => [file, entries.length])),
  );
});
