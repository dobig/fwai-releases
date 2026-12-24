import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapter.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EventStore from "../EventStore.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as FwaiFields from "./fwaiFields.ts";
import { withMessageAuthor } from "./MessageAuthor.ts";
import { makeActingAccounts } from "./OrchestratorFwai.ts";

// A group chat delivery's identity follows every run that comes of it. `originBotDeliveryId`
// and the account go to delegated children and grandchildren; `botDeliveryId` (which answers the
// group) stays on the bound thread's own runs.

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "chat-bot-lineage" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const botThreadId = ThreadId.make("thread:bot");

const createThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:bot"),
    threadId: botThreadId,
    projectId: ProjectId.make("project:bot"),
    title: "Bot",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

const groupDispatch = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("chat-bot:delivery-1"),
    messageId: MessageId.make("chat-bot:delivery-1"),
    threadId: botThreadId,
    text: "group message",
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    dispatchMode: { type: "start_immediately" },
    actingAccountId: "root-user",
    originBotDeliveryId: "delivery-1",
    botDeliveryId: "delivery-1",
    runtimeModeCeiling: "auto",
  });
  return (yield* orchestrator.getThreadProjection(botThreadId)).runs.at(-1)!;
});

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    const childThreadId = projection.subagents.find(
      (task_) => task_.prompt === task,
    )!.childThreadId!;
    return (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
  });

const identity = (run: OrchestrationV2Run) => ({
  actingAccountId: run.actingAccountId,
  originBotDeliveryId: run.originBotDeliveryId,
  botDeliveryId: run.botDeliveryId,
  runtimeModeCeiling: run.runtimeModeCeiling,
});

it.layer(layerTest)("group chat run identity", (it) => {
  it.effect(
    "the delivery's run, its delegated child and grandchild all act for the root user",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const run = yield* groupDispatch;
        assert.deepStrictEqual(identity(run), {
          actingAccountId: "root-user",
          originBotDeliveryId: "delivery-1",
          botDeliveryId: "delivery-1",
          runtimeModeCeiling: "auto",
        });
        const child = yield* delegate(botThreadId, "child task");
        assert.deepStrictEqual(identity(child), {
          actingAccountId: "root-user",
          originBotDeliveryId: "delivery-1",
          botDeliveryId: undefined,
          runtimeModeCeiling: "auto",
        });
        const grandchild = yield* delegate(child.threadId, "grandchild task");
        assert.deepStrictEqual(identity(grandchild), identity(child));
        // The threads its delegated tasks created are the request's, at any depth.
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        for (const threadId of [child.threadId, grandchild.threadId]) {
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(thread.originBotDeliveryId, "delivery-1");
        }
      }),
  );

  it.effect("a worktree handoff's continuation keeps the delivery and its ceiling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:handoff");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:handoff"),
        threadId,
        projectId: ProjectId.make("project:bot"),
        title: "Handoff",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("chat-bot:delivery-2"),
        messageId: MessageId.make("chat-bot:delivery-2"),
        threadId,
        text: "group message",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "start_immediately" },
        actingAccountId: "root-user",
        originBotDeliveryId: "delivery-2",
        botDeliveryId: "delivery-2",
        runtimeModeCeiling: "approval-required",
      });
      const groupRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      // What WorktreeMcpService sends for the run that asked to move.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("handoff:delivery-2"),
        threadId,
        branch: "feature",
        worktreePath: "/workspace/handoff-worktree",
        expectedWorktreePath: null,
        continuation: { messageId: MessageId.make("handoff:continue"), text: "carry on" },
        ...FwaiFields.handoffContinuationFields(groupRun),
      });
      const continuation = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("handoff:continue"),
      )!;
      assert.deepStrictEqual(identity(continuation), {
        actingAccountId: "root-user",
        originBotDeliveryId: "delivery-2",
        botDeliveryId: "delivery-2",
        runtimeModeCeiling: "approval-required",
      });
    }),
  );
});

it.effect("a command naming no ceiling keeps the one of the same account's live run", () =>
  Effect.gen(function* () {
    const { resolveActingAccountId } = makeActingAccounts(unusedStore);
    const live = { ...groupRun, status: "running" } as OrchestrationV2Run;
    const resolved = yield* resolveActingAccountId(
      dispatchCommand({ actingAccountId: "root-user" }),
      [live],
    );
    assert.strictEqual(resolved.runtimeModeCeiling, "auto");
  }),
);

it("the administrator's limit for a run's project commands is no broader than its ceiling", () => {
  assert.strictEqual(FwaiFields.maxModeUnderRun(undefined, groupRun), "auto");
  assert.strictEqual(
    FwaiFields.maxModeUnderRun("approval-required", groupRun),
    "approval-required",
  );
  assert.strictEqual(FwaiFields.maxModeUnderRun(undefined, undefined), undefined);
});

// The continuation chain, read the way the orchestrator reads it for every new run.

const groupRun = {
  id: RunId.make("run-group"),
  threadId: botThreadId,
  actingAccountId: "root-user",
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  runtimeModeCeiling: "auto",
} as unknown as OrchestrationV2Run;

const dispatchCommand = (
  extra: Partial<Extract<OrchestrationV2Command, { type: "message.dispatch" }>>,
) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make("continue"),
    messageId: MessageId.make("continue"),
    threadId: botThreadId,
    text: "continue",
    attachments: [],
    createdBy: "system",
    creationSource: "server",
    dispatchMode: { type: "queue_after_active" },
    ...extra,
  }) as Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

const unusedStore = {
  getThreadRecords: () => Effect.die("unused"),
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];

it.effect.each([
  ["restart", { restartContinuationOfRunId: groupRun.id }],
  ["usage limit", { usageLimitContinuationOfRunId: groupRun.id }],
  ["manual", { manualContinuationOfRunId: groupRun.id }],
  ["delegated completion", { delegatedCompletion: { parentRunId: groupRun.id } as never }],
] as const)("a %s continuation stays the delivery's, and answers the group", ([, extra]) =>
  Effect.gen(function* () {
    const { resolveActingAccountId } = makeActingAccounts(unusedStore);
    const resolved = yield* resolveActingAccountId(dispatchCommand(extra), [groupRun]);
    assert.deepStrictEqual(FwaiFields.runFields(resolved), {
      runtimeModeCeiling: "auto",
      actingAccountId: "root-user",
      originBotDeliveryId: "delivery-1",
      botDeliveryId: "delivery-1",
    });
  }),
);

it.effect("a message from a group chat child's live run carries the origin, never the reply", () =>
  Effect.gen(function* () {
    const childRun = {
      ...groupRun,
      threadId: ThreadId.make("thread:child"),
      botDeliveryId: undefined,
      status: "running",
    } as unknown as OrchestrationV2Run;
    const store = {
      getThreadRecords: () =>
        Effect.succeed({ runs: [{ ...childRun, botDeliveryId: "delivery-1" }] }),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
    const { resolveActingAccountId } = makeActingAccounts(store);
    const resolved = yield* resolveActingAccountId(
      dispatchCommand({ senderThreadId: ThreadId.make("thread:child") }),
      [],
    );
    assert.strictEqual(FwaiFields.runFields(resolved).botDeliveryId, undefined);
    assert.strictEqual(FwaiFields.runFields(resolved).originBotDeliveryId, "delivery-1");
  }),
);

it("a worktree handoff continues as the delivery", () => {
  const metadata = {
    type: "thread.metadata.update",
    commandId: CommandId.make("handoff"),
    threadId: botThreadId,
    ...FwaiFields.handoffContinuationFields(groupRun),
  } as Parameters<typeof FwaiFields.continuationFields>[0];
  assert.deepStrictEqual(FwaiFields.continuationFields(metadata), {
    actingAccountId: "root-user",
    originBotDeliveryId: "delivery-1",
    botDeliveryId: "delivery-1",
    runtimeModeCeiling: "auto",
  });
});

it("a client cannot claim a group chat delivery", () => {
  const claimed = withMessageAuthor(
    dispatchCommand({
      originBotDeliveryId: "delivery-1",
      botDeliveryId: "delivery-1",
      createdBy: "user",
    }),
    undefined,
  );
  assert.isFalse("originBotDeliveryId" in claimed);
  assert.isFalse("botDeliveryId" in claimed);
  const handoff = withMessageAuthor(
    {
      type: "thread.metadata.update",
      commandId: CommandId.make("m"),
      threadId: botThreadId,
      continuationOriginBotDeliveryId: "delivery-1",
      continuationBotDeliveryId: "delivery-1",
    } as OrchestrationV2Command,
    undefined,
  );
  assert.isFalse("continuationOriginBotDeliveryId" in handoff);
  assert.isFalse("continuationBotDeliveryId" in handoff);
});
