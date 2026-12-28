// fwai: the wakes of a pull request watch the owner's turn started, and the wake-ups after them,
// keep that turn's client, so a chat send can still reach it; an owner's async answer starts its
// run from the client it answered in. Nobody else's watch or question lends a client.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as FwaiClientActions from "../../fwai/clientActions/FwaiClientActions.ts";
import { currentCallerWatch } from "../../mcp/fwai/callerRun.ts";
import { requestOriginClient } from "../../mcp/fwai/currentClient/originClient.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectionReplay from "../../../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapter.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import * as FwaiFields from "./fwaiFields.ts";
import { withMessageAuthor } from "./MessageAuthor.ts";
import { makeActingAccounts } from "./OrchestratorFwai.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread:watch-wake-origin");
const providerThreadId = ProviderThreadId.make("provider-thread:watch-wake-origin");
const phone = { sessionId: AuthSessionId.make("session-phone") };
const key = { host: "github.com", repository: "dobig/fwai_code", number: 978 };

const idleAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("these tests do not run provider sessions"),
};

const encodeWatch = Schema.encodeEffect(ThreadPullRequestWatch);
const decodeWatch = Schema.decodeEffect(ThreadPullRequestWatch);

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
    FwaiClientActions.layer,
  ).pipe(Layer.provide(NodeCrypto.layer));
};

const runEvent = (
  type: "run.created" | "run.updated",
  run: Pick<OrchestrationV2Run, "ordinal"> & Partial<OrchestrationV2Run>,
  now: DateTime.Utc,
) => {
  const runId = run.id ?? RunId.make(`run:watch-wake-origin:${run.ordinal}`);
  return {
    id: EventId.make(`evt:watch-wake-origin:${type}:${runId}`),
    type,
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make(`message:watch-wake-origin:${run.ordinal}`),
      rootNodeId: NodeId.make(`node:watch-wake-origin:${run.ordinal}`),
      activeAttemptId: null,
      status: "completed" as const,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
      ...run,
    } as OrchestrationV2Run,
  };
};

/** The thread, with the owner's finished turn sent from the phone. */
const seedOwnerTurn = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:watch-wake-origin"),
    title: "watch wake",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [runEvent("run.created", { ordinal: 1, originClientSessionId: phone.sessionId }, now)],
  });
});

/** The thread's next new run, once `start` has run. */
const nextRun = <A, E, R>(start: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const created = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event): event is Extract<OrchestrationV2DomainEvent, { type: "run.created" }> =>
          event.type === "run.created" && event.threadId === threadId,
      ),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* start;
    const run = Option.getOrThrow(yield* Fiber.join(created)).payload;
    // The turn runs and ends, so the provider's next wake-up comes of it.
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [runEvent("run.updated", { ...run, startedAt: now, completedAt: now }, now)],
    });
    return run;
  });

const watchOfThread = Effect.gen(function* () {
  const shell = yield* (yield* Orchestrator.OrchestratorV2).getThreadShell(threadId);
  return shell?.pullRequests?.[0]?.watch;
});

/** The watch start PullRequestWatchService sends for the calling run. */
const startWatch = (fwaiRun: McpInvocationContext.McpInvocationScope["fwaiRun"]) =>
  Effect.gen(function* () {
    const caller = yield* currentCallerWatch(threadId).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope(fwaiRun)),
    );
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${JSON.stringify(fwaiRun)}`),
      threadId,
      ...key,
      watching: true,
      link: { url: "https://github.com/dobig/fwai_code/pull/978", source: "agent" },
      ...caller,
    });
  });

/** The monitor finds checks finished and wakes the thread. */
const prWake = (wakes: number) =>
  Effect.gen(function* () {
    const watch = yield* watchOfThread;
    assert.isDefined(watch);
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`pr-wake:${wakes}`),
      threadId,
      ...key,
      startedAt: watch!.startedAt,
      watch: { ...watch!, headSha: `head-${wakes}`, wakes },
      wake: {
        messageId: MessageId.make(`pr-wake:${wakes}`),
        text: "Checks finished.",
        notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#978" },
      },
    });
  });

/** The provider's background command finishes and wakes the agent without a message. */
const backgroundWake = Effect.gen(function* () {
  const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  yield* requests.offer({
    threadId,
    providerThreadId,
    driver,
    detail: "Command 'gh pr checks' finished.",
    delivery: "message_text",
  });
});

const scope = (
  fwaiRun: McpInvocationContext.McpInvocationScope["fwaiRun"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-watch-wake"),
  requestNamespace: "watch-wake",
  thread: { threadId, providerSessionId: "watch-wake", providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  fwaiRun,
});

const runScope = (run: OrchestrationV2Run) =>
  scope({
    ...(run.originClientSessionId === undefined
      ? {}
      : { originClientSessionId: run.originClientSessionId }),
    ...(run.inheritedOriginClient === true ? { inheritedOriginClient: true } : {}),
  });

/** The phone serving client actions, answering each chat send. */
const servePhone = (sent: Array<string>) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(phone, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) => {
      if (request.request.action === "chat") sent.push(request.request.chat.tool);
      return actions.respond(phone, {
        requestId: request.requestId,
        outcome: { type: "ok", result: { action: "chat", result: {} } },
      });
    }).pipe(Effect.forkScoped);
  });

const chatSend = (run: OrchestrationV2Run) =>
  requestOriginClient(
    {
      action: "chat",
      chat: { tool: "send", input: { action: "send", conversationId: "c-1", body: "Done." } },
    },
    { sameAccountStandIn: true },
  ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, runScope(run)));

it.effect(
  "an owner turn's PR watch wakes with its client, and so does the wake-up after it",
  () => {
    const sent: Array<string> = [];
    return Effect.gen(function* () {
      yield* seedOwnerTurn;
      yield* servePhone(sent);
      yield* startWatch({ originClientSessionId: phone.sessionId });
      const watched = yield* nextRun(prWake(1));
      assert.strictEqual(watched.originClientSessionId, phone.sessionId);
      assert.isTrue(watched.inheritedOriginClient);
      const woken = yield* nextRun(backgroundWake);
      assert.strictEqual(woken.originClientSessionId, phone.sessionId);
      assert.isTrue(woken.inheritedOriginClient);
      yield* chatSend(woken);
      assert.deepStrictEqual(sent, ["send"]);
    }).pipe(Effect.provide(harness("watch-wake-owner")), Effect.scoped);
  },
);

it.effect("a watch keeps its client through syncs and a projection rebuild", () =>
  Effect.gen(function* () {
    yield* seedOwnerTurn;
    yield* startWatch({ originClientSessionId: phone.sessionId });
    const started = yield* watchOfThread;
    assert.strictEqual(started?.originClientSessionId, phone.sessionId);
    // A sync's watch is the monitor's fresh read, which names no client.
    const { originClientSessionId: _client, ...read } = started!;
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make("pr-sync"),
      threadId,
      ...key,
      startedAt: started!.startedAt,
      watch: { ...read, headSha: "head-2", wakes: 1 },
    });
    assert.strictEqual((yield* watchOfThread)?.originClientSessionId, phone.sessionId);
    assert.isTrue((yield* (yield* ProjectionReplay.ProjectionReplay).rebuild).valid);
    assert.strictEqual((yield* watchOfThread)?.originClientSessionId, phone.sessionId);
    // A watch stored before the field reads as one without a client, and wakes with none.
    const stored = yield* decodeWatch(yield* encodeWatch(read));
    assert.isUndefined(stored.originClientSessionId);
    assert.deepStrictEqual(FwaiFields.watchWakeFields([stored]), {});
  }).pipe(Effect.provide(harness("watch-wake-sync")), Effect.scoped),
);

it.effect("a watch started again takes its new starter's client, or none", () =>
  Effect.gen(function* () {
    yield* seedOwnerTurn;
    yield* startWatch({ originClientSessionId: phone.sessionId });
    yield* startWatch({ originClientSessionId: "session-laptop" });
    assert.strictEqual((yield* watchOfThread)?.originClientSessionId, "session-laptop");
    // A client's own start: the server stamps nothing on it.
    yield* startWatch(undefined);
    assert.isUndefined((yield* watchOfThread)?.originClientSessionId);
  }).pipe(Effect.provide(harness("watch-wake-restart")), Effect.scoped),
);

it.effect("a scheduled, webhook, colleague or group run's watch wakes with no client", () =>
  Effect.gen(function* () {
    for (const caller of [
      { unattended: true as const },
      { actingAccountId: "colleague" },
      { originBotDeliveryId: "delivery-1" },
    ]) {
      const fields = yield* currentCallerWatch(threadId).pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scope({ originClientSessionId: phone.sessionId, ...caller }),
        ),
      );
      assert.notProperty(fields, "originClientSessionId");
      // Even a watch that somehow held one keeps none for such a starter.
      const watch = FwaiFields.watchOf(
        { startedAt: "2026-12-28T00:00:00.000Z", originClientSessionId: phone.sessionId },
        { type: "thread.pull-request.watch", ...caller },
        undefined,
      );
      assert.notProperty(watch, "originClientSessionId");
      assert.deepStrictEqual(
        FwaiFields.watchWakeFields([
          {
            startedAt: "2026-12-28T00:00:00.000Z",
            originClientSessionId: phone.sessionId,
            ...caller,
          },
        ]),
        FwaiFields.narrowedIdentity([caller]),
      );
    }
  }),
);

it.effect("a watch the owner's turn starts on another thread lends that thread no client", () =>
  Effect.gen(function* () {
    const fields = yield* currentCallerWatch("thread:other").pipe(
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        scope({ originClientSessionId: phone.sessionId }),
      ),
    );
    assert.notProperty(fields, "originClientSessionId");
  }),
);

it("a wake of several watches borrows a client only when every one is the owner's", () => {
  const owner = (startedAt: string, client: string) => ({
    startedAt,
    originClientSessionId: client,
  });
  const earlier = owner("2026-12-28T01:00:00.000Z", "session-laptop");
  const later = owner("2026-12-28T02:00:00.000Z", "session-phone");
  assert.deepStrictEqual(FwaiFields.watchWakeFields([later, earlier]), {
    originClientSessionId: "session-phone",
    inheritedOriginClient: true,
  });
  assert.deepStrictEqual(FwaiFields.watchWakeFields([earlier, { startedAt: later.startedAt }]), {});
  assert.deepStrictEqual(
    FwaiFields.watchWakeFields([
      later,
      { startedAt: earlier.startedAt, originBotDeliveryId: "d1" },
    ]),
    { originBotDeliveryId: "d1" },
  );
  assert.deepStrictEqual(FwaiFields.watchWakeFields([earlier, { ...later, unattended: true }]), {
    unattended: true,
  });
});

it("a client's command cannot name the client a watch or an answer borrows", () => {
  const owner = { sessionId: "session-phone" };
  const watch = withMessageAuthor(
    {
      type: "thread.pull-request.watch",
      commandId: CommandId.make("claimed-watch"),
      threadId,
      ...key,
      watching: true,
      originClientSessionId: "session-other",
    },
    undefined,
    undefined,
    owner.sessionId,
  );
  assert.notProperty(watch, "originClientSessionId");
  const respond = (originClientSessionId?: string): OrchestrationV2Command => ({
    type: "runtime-request.respond",
    commandId: CommandId.make("claimed-answer"),
    threadId,
    requestId: RuntimeRequestId.make("request-1"),
    answers: {},
    ...(originClientSessionId === undefined ? {} : { originClientSessionId }),
  });
  // The owner's answer names the session it came from, whatever the client claimed.
  assert.propertyVal(
    withMessageAuthor(respond("session-other"), undefined, undefined, owner.sessionId),
    "originClientSessionId",
    owner.sessionId,
  );
  assert.notProperty(
    withMessageAuthor(respond("session-other"), undefined),
    "originClientSessionId",
  );
  const colleague = withMessageAuthor(
    respond("session-other"),
    { accountId: "colleague", shareIds: ["share-1"] } as never,
    undefined,
    "session-colleague",
  );
  assert.notProperty(colleague, "originClientSessionId");
});

it.effect("an owner's async answer starts its run from the client it answered in", () =>
  Effect.gen(function* () {
    const asking = (fields: Partial<OrchestrationV2Run> = {}) =>
      ({
        id: RunId.make("run-asking"),
        threadId,
        status: "waiting",
        ...fields,
      }) as OrchestrationV2Run;
    const answer = (
      run: OrchestrationV2Run,
      command: Partial<Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>> = {},
    ) =>
      makeActingAccounts({
        getRun: () => Effect.succeed(run),
        getThreadRecords: () => Effect.die("unused"),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]).answerIdentity(
        {
          type: "runtime-request.respond",
          commandId: CommandId.make("answer"),
          threadId,
          requestId: RuntimeRequestId.make("request-1"),
          answers: {},
          originClientSessionId: phone.sessionId,
          ...command,
        },
        run.id,
      );
    assert.propertyVal(yield* answer(asking()), "originClientSessionId", phone.sessionId);
    assert.notProperty(yield* answer(asking()), "inheritedOriginClient");
    for (const run of [
      asking({ actingAccountId: "colleague" }),
      asking({ originBotDeliveryId: "delivery-1" }),
      asking({ unattended: true }),
    ]) {
      assert.notProperty(yield* answer(run), "originClientSessionId");
    }
    assert.notProperty(yield* answer(asking(), { createdBy: "agent" }), "originClientSessionId");
    // The run the answer starts uses that client, as one the owner's message starts does.
    const { resolveActingAccountId } = makeActingAccounts(
      {} as ProjectionStore.ProjectionStoreV2["Service"],
    );
    const identity = yield* resolveActingAccountId(
      {
        type: "message.dispatch",
        commandId: CommandId.make("answer"),
        threadId,
        messageId: MessageId.make("async-answer:request-1"),
        text: "Yes",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "server",
        ...(yield* answer(asking())),
      },
      [],
    );
    assert.deepInclude(identity, {
      originClientSessionId: phone.sessionId,
      inheritedOriginClient: undefined,
    });
  }),
);
