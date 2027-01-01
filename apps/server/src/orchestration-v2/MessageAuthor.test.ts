import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  ProviderSessionId,
  RuntimeRequestId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import { layerProviderEventIngestor } from "./fwai/fwaiIngestor.testkit.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { isOwnerRun, withMessageAuthor } from "./ThreadManagementService.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for message authors"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "message-author" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
).pipe(Layer.provide(NodeCrypto.layer));
const layerIngestorTest = layerProviderEventIngestor("message-author").pipe(
  Layer.provideMerge(layerTest),
);

const threadId = ThreadId.make("thread:message-author");

const message = (id: string) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    text: "Hello",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  }) as const;

const collaborator = { accountId: "gateway-user-1", organization: null, shareIds: [] };
const ownerOverRelay = { accountId: "gateway-owner", organization: null };

it("replaces any author a client claims with the session's account", () => {
  const claimed = {
    ...message("claimed"),
    authorAccountId: "someone-else",
    dispatchMode: { type: "defer_start" as const },
  };
  assert.equal(
    (withMessageAuthor(claimed, collaborator) as { authorAccountId?: string }).authorAccountId,
    "gateway-user-1",
  );
  assert.notProperty(withMessageAuthor(claimed, undefined), "authorAccountId");
  const ceilingClaimed = { ...claimed, runtimeModeCeiling: "full-access" as const };
  assert.notProperty(withMessageAuthor(ceilingClaimed, undefined), "runtimeModeCeiling");
  assert.equal(
    (
      withMessageAuthor(ceilingClaimed, collaborator, "approval-required") as {
        runtimeModeCeiling?: string;
      }
    ).runtimeModeCeiling,
    "approval-required",
  );
});

it("lets only a collaborator's session name the account a run acts for", () => {
  const claimed = {
    ...message("acting-claimed"),
    actingAccountId: "someone-else",
    dispatchMode: { type: "defer_start" as const },
  };
  const acting = (principal: Parameters<typeof withMessageAuthor>[1]) =>
    (withMessageAuthor(claimed, principal) as { actingAccountId?: string }).actingAccountId;
  assert.equal(acting(collaborator), "gateway-user-1");
  assert.isUndefined(acting(ownerOverRelay));
  assert.isUndefined(acting(undefined));
});

it.effect("keeps the author on the message and its timeline item", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-message-author"),
      threadId,
      projectId: ProjectId.make("project:message-author"),
      title: "Authors",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      ...message("authored"),
      authorAccountId: "gateway-user-1",
      runtimeModeCeiling: "approval-required",
      dispatchMode: { type: "defer_start" },
    });
    yield* orchestrator.dispatch({ ...message("local"), dispatchMode: { type: "defer_start" } });

    const projection = yield* projections.getThreadProjection(threadId);
    const byId = (id: string) => projection.messages.find((item) => item.id === MessageId.make(id));
    assert.equal(byId("authored")?.authorAccountId, "gateway-user-1");
    assert.isUndefined(byId("local")?.authorAccountId);
    const item = projection.turnItems.find(
      (turnItem) =>
        turnItem.type === "user_message" && turnItem.messageId === MessageId.make("authored"),
    );
    assert.equal(item?.type === "user_message" ? item.authorAccountId : null, "gateway-user-1");
    const runOf = (id: string) =>
      projection.runs.find((run) => run.userMessageId === MessageId.make(id));
    assert.equal(runOf("authored")?.runtimeModeCeiling, "approval-required");
    assert.isUndefined(runOf("local")?.runtimeModeCeiling);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("names the collaborator whose message started the run on its pending approval", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-requester"),
      threadId,
      projectId: ProjectId.make("project:message-author"),
      title: "Requesters",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      ...message("collaborator"),
      authorAccountId: "gateway-user-1",
      dispatchMode: { type: "defer_start" },
    });
    yield* orchestrator.dispatch({ ...message("owner"), dispatchMode: { type: "defer_start" } });
    const projection = yield* projections.getThreadProjection(threadId);
    const runOf = (id: string) =>
      projection.runs.find((run) => run.userMessageId === MessageId.make(id))!.id;

    const approvalFor = (runId: ReturnType<typeof runOf>) =>
      ingestor
        .normalize({
          providerSessionId: ProviderSessionId.make("session:requester"),
          providerInstanceId: instanceId,
          threadId,
          runId,
          event: {
            type: "runtime_request.updated",
            driver: ProviderDriverKind.make("codex"),
            threadId,
            runtimeRequest: {
              id: RuntimeRequestId.make(`request:${runId}`),
              nodeId: NodeId.make(`node:${runId}`),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: projection.thread.createdAt,
              resolvedAt: null,
            },
          },
        })
        .pipe(
          Effect.map((events) => {
            const event = events[0];
            return event?.type === "runtime-request.updated"
              ? event.payload.requestedByAccountId
              : "not a runtime request";
          }),
        );
    assert.equal(yield* approvalFor(runOf("collaborator")), "gateway-user-1");
    assert.isUndefined(yield* approvalFor(runOf("owner")));
  }).pipe(Effect.provide(layerIngestorTest)),
);

const createThread = (
  id: ThreadId,
  runtimeMode: "full-access" | "approval-required" = "full-access",
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: id,
      projectId: ProjectId.make("project:message-author"),
      title: "Acting accounts",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

const send = (
  id: string,
  fields: Partial<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> = {},
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      ...message(id),
      dispatchMode: { type: "start_immediately" },
      ...fields,
    }),
  );

const runFor = (thread: ThreadId, id: string) =>
  Effect.map(
    Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) => store.getThreadProjection(thread)),
    (projection) => projection.runs.find((run) => run.userMessageId === MessageId.make(id)),
  );

it.effect("records the collaborator a run acts for, and none for the owner", () =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    yield* send("collaborator", {
      authorAccountId: "gateway-user-1",
      actingAccountId: "gateway-user-1",
      dispatchMode: { type: "defer_start" },
    });
    yield* send("owner", {
      authorAccountId: "gateway-owner",
      dispatchMode: { type: "defer_start" },
    });
    const collaboratorRun = yield* runFor(threadId, "collaborator");
    const ownerRun = yield* runFor(threadId, "owner");
    assert.equal(collaboratorRun?.actingAccountId, "gateway-user-1");
    assert.isFalse(isOwnerRun(collaboratorRun!));
    assert.isUndefined(ownerRun?.actingAccountId);
    assert.isTrue(isOwnerRun(ownerRun!));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records which collaborator answered a question, and nobody for the owner", () =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make("session:answers");
    yield* store.apply({
      id: EventId.make("session:answers"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: "gpt-5",
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    for (const [name, principal] of [
      ["theirs", collaborator],
      ["own", ownerOverRelay],
    ] as const) {
      const requestId = RuntimeRequestId.make(name);
      yield* store.apply({
        id: EventId.make(`request:${name}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId: NodeId.make(`node:${name}`),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        },
      });
      yield* orchestrator.dispatch(
        withMessageAuthor(
          {
            type: "runtime-request.respond",
            commandId: CommandId.make(`answer:${name}`),
            threadId,
            requestId,
            answers: { q: "merge" },
          },
          principal,
        ),
      );
    }
    const by = (name: string) =>
      Effect.map(store.getRuntimeRequest(threadId, RuntimeRequestId.make(name)), (request) => [
        request?.status,
        request?.answeredByAccountId,
      ]);
    assert.deepEqual(yield* by("theirs"), ["resolved", collaborator.accountId]);
    assert.deepEqual(yield* by("own"), ["resolved", undefined]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("queues a collaborator's steer into a run acting for someone else", () =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    yield* send("owner-active");
    const active = (yield* runFor(threadId, "owner-active"))!;
    yield* send("collaborator-steer", {
      authorAccountId: "gateway-user-1",
      actingAccountId: "gateway-user-1",
      dispatchMode: { type: "steer_active", targetRunId: active.id },
    });
    const queued = yield* runFor(threadId, "collaborator-steer");
    assert.equal(queued?.status, "queued");
    assert.equal(queued?.actingAccountId, "gateway-user-1");
    // Queued behind the owner's run, not waiting to steer it once it is ready.
    assert.isUndefined(queued?.steerWhenReadyRunId);
    assert.isUndefined((yield* runFor(threadId, "owner-active"))?.actingAccountId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses to promote a collaborator's queued message into the owner's run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createThread(threadId);
    yield* send("owner-running");
    const active = (yield* runFor(threadId, "owner-running"))!;
    yield* send("collaborator-queued", {
      authorAccountId: "gateway-user-1",
      actingAccountId: "gateway-user-1",
      dispatchMode: { type: "queue_after_active" },
    });
    const queued = (yield* runFor(threadId, "collaborator-queued"))!;
    const refused = yield* orchestrator
      .dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote-collaborator"),
        threadId,
        queuedRunId: queued.id,
        targetRunId: active.id,
      })
      .pipe(Effect.flip);
    assert.include(String(refused.cause), "only a run acting for the same account");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("passes the acting account to what the run starts", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const childThreadId = ThreadId.make("thread:acting-child");
    yield* createThread(threadId);
    yield* createThread(childThreadId);
    yield* send("collaborator-parent", {
      authorAccountId: "gateway-user-1",
      actingAccountId: "gateway-user-1",
    });
    const parentRun = (yield* runFor(threadId, "collaborator-parent"))!;

    // An agent's message to another thread, as t3_thread_launch, create_threads and thread_send send.
    yield* send("agent-message", {
      threadId: childThreadId,
      senderThreadId: threadId,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(
      (yield* runFor(childThreadId, "agent-message"))?.actingAccountId,
      "gateway-user-1",
    );

    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("acting-delegate"),
      parentThreadId: threadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Check the build",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const delegated = (yield* projections.getThreadProjection(threadId)).subagents[0]!;
    const delegatedRuns = (yield* projections.getThreadProjection(delegated.childThreadId!)).runs;
    assert.deepEqual(
      delegatedRuns.map((run) => run.actingAccountId),
      ["gateway-user-1"],
    );
  }).pipe(Effect.provide(layerTest)),
);

const createWithFirstMessage = (
  id: ThreadId,
  initialMessage: Partial<
    NonNullable<
      Extract<OrchestrationV2Command, { readonly type: "thread.create" }>["initialMessage"]
    >
  >,
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: id,
      projectId: ProjectId.make("project:message-author"),
      title: "Launched",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "mcp",
      initialMessage: {
        messageId: MessageId.make(`first:${id}`),
        text: "Start here",
        attachments: [],
        ...initialMessage,
      },
    }),
  );

it("lets no client claim the account or ceiling of a thread's first run or a handoff's continuation", () => {
  const create = {
    type: "thread.create",
    commandId: CommandId.make("create-claimed"),
    threadId,
    projectId: ProjectId.make("project:message-author"),
    title: "Claimed",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    initialMessage: {
      messageId: MessageId.make("first-claimed"),
      text: "Hi",
      attachments: [],
      actingAccountId: "someone-else",
      runtimeModeCeiling: "full-access",
    },
  } satisfies OrchestrationV2Command;
  for (const principal of [collaborator, ownerOverRelay, undefined]) {
    const first = (withMessageAuthor(create, principal) as typeof create).initialMessage;
    assert.notProperty(first, "actingAccountId");
    assert.notProperty(first, "runtimeModeCeiling");
    assert.equal(first.text, "Hi");
  }
  const handoff = {
    type: "thread.metadata.update",
    commandId: CommandId.make("handoff-claimed"),
    threadId,
    worktreePath: "/worktrees/claimed",
    continuation: { messageId: MessageId.make("continue-claimed"), text: "Go on" },
    continuationActingAccountId: "someone-else",
  } satisfies OrchestrationV2Command;
  const stripped = withMessageAuthor(handoff, collaborator);
  assert.notProperty(stripped, "continuationActingAccountId");
  assert.deepEqual((stripped as typeof handoff).continuation, handoff.continuation);
});

it.effect("starts a launched thread's first run for the account and ceiling the server set", () =>
  Effect.gen(function* () {
    const launched = ThreadId.make("thread:launched-explicit");
    yield* createWithFirstMessage(launched, {
      actingAccountId: "gateway-user-1",
      runtimeModeCeiling: "approval-required",
    });
    const run = yield* runFor(launched, `first:${launched}`);
    assert.equal(run?.actingAccountId, "gateway-user-1");
    assert.equal(run?.runtimeModeCeiling, "approval-required");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a thread a collaborator's run creates acts for them, under their ceiling", () =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    yield* send("collaborator-launcher", {
      authorAccountId: "gateway-user-1",
      actingAccountId: "gateway-user-1",
      runtimeModeCeiling: "approval-required",
    });
    // As t3_thread_launch and create_threads create it: the first message names the sending thread.
    const launched = ThreadId.make("thread:launched-by-collaborator");
    yield* createWithFirstMessage(launched, { senderThreadId: threadId });
    const run = yield* runFor(launched, `first:${launched}`);
    assert.equal(run?.actingAccountId, "gateway-user-1");
    assert.equal(run?.runtimeModeCeiling, "approval-required");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("queues a handoff's continuation for the collaborator whose run handed off", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createThread(threadId);
    yield* send("collaborator-handoff", {
      authorAccountId: "gateway-user-1",
      actingAccountId: "gateway-user-1",
      runtimeModeCeiling: "approval-required",
    });
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("handoff-continuation"),
      threadId,
      branch: "feature/handoff",
      worktreePath: "/worktrees/handoff",
      expectedWorktreePath: null,
      continuation: { messageId: MessageId.make("handoff-continue"), text: "Go on" },
      continuationActingAccountId: "gateway-user-1",
    });
    const run = yield* runFor(threadId, "handoff-continue");
    assert.isDefined(run);
    assert.equal(run?.actingAccountId, "gateway-user-1");
  }).pipe(Effect.provide(layerTest)),
);
