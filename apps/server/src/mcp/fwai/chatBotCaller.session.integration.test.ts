import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadId,
  ThreadId as ThreadIds,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { McpInvocationScope } from "../McpInvocationContext.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import { callerRunIdentity } from "./callerRun.ts";
import { callerLookup, callerRunFields } from "./chatBotCaller.ts";
import { isOtherAccountRun } from "./collaboratorGate.ts";
import { asksOwner, groupChatOffers } from "./groupChatGate.ts";
import type { FwaiCallerRun } from "./callerRun.ts";

/** The identity `/mcp` auth read, without the modes every thread caller carries. */
const identityOf = (run: FwaiCallerRun | undefined) => {
  if (run === undefined) return undefined;
  const { modes: _modes, runId: _runId, ...identity } = run;
  return Object.keys(identity).length === 0 ? undefined : identity;
};

// R87 with the ids the server really mints: the credential comes from the real registry (its
// providerSessionId is a random uuid), runs and provider threads from the real orchestrator and
// SQLite projection (ids from the IdAllocator). Nothing here may hinge on the two ids matching.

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
const layerRuntime = ThreadManagementService.layer.pipe(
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
        { name: "chat-bot-session-taint" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(
    McpSessionRegistry.layer.pipe(
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-session-taint")),
        }),
      ),
      Layer.provide(NodeHttpServer.layerTest),
      Layer.provide(NodeCrypto.layer),
    ),
  ),
);

const group = {
  actingAccountId: "alice",
  originBotDeliveryId: "delivery-taint",
  botDeliveryId: "delivery-taint",
  runtimeModeCeiling: "approval-required" as const,
};

const harness = (key: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const registry = yield* McpSessionRegistry.McpSessionRegistry;
    const lookup = yield* callerLookup;
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-05T10:00:00Z")));
    let sequence = 0;
    const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
      projections.apply({
        ...event,
        id: EventId.make(`event:${key}:${sequence++}`),
      } as OrchestrationV2DomainEvent);
    const tick = TestClock.adjust("1 minute");

    const createThread = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:session-taint"),
        title: "Bound",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

    const start = Effect.fn(function* (run: OrchestrationV2Run) {
      const now = yield* DateTime.now;
      yield* apply({
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      });
      return (yield* orchestrator.getThreadProjection(run.threadId)).runs.find(
        (candidate) => candidate.id === run.id,
      )!;
    });

    /** Sends a message and starts its run, as the provider would. */
    const send = Effect.fn(function* (
      threadId: ThreadId,
      name: string,
      options: {
        readonly group?: boolean;
        readonly clear?: boolean;
        /** Run fields the server sets, in place of the group's. */
        readonly account?: Partial<typeof group>;
      } = {},
    ) {
      yield* tick;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${key}:${name}`),
        messageId: MessageId.make(`message:${key}:${name}`),
        threadId,
        text: name,
        attachments: [],
        createdBy: options.group === true ? "agent" : "user",
        creationSource: options.group === true ? "server" : "web",
        dispatchMode: { type: "start_immediately" },
        ...(options.clear === true ? { freshContext: true } : {}),
        ...(options.group === true ? group : {}),
        ...options.account,
      });
      return yield* start((yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!);
    });

    const complete = Effect.fn(function* (run: OrchestrationV2Run) {
      yield* tick;
      const now = yield* DateTime.now;
      const current = (yield* orchestrator.getThreadProjection(run.threadId)).runs.find(
        (candidate) => candidate.id === run.id,
      )!;
      yield* apply({
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...current, status: "completed", completedAt: now },
      });
    });

    /** A credential for the thread's provider session, issued now, as `/mcp` auth resolves it. */
    const issue = Effect.fn(function* (threadId: ThreadId, subagent = false) {
      yield* tick;
      const { config } = yield* registry.issue({
        threadId,
        providerInstanceId: instanceId,
        ...(subagent ? { subagent: true } : {}),
      });
      const scope = yield* registry.resolve(config.authorizationHeader.replace(/^Bearer /, ""));
      assert.isDefined(scope?.thread);
      return scope!;
    });

    /** What `/mcp` auth reads for a call made with this credential now. */
    const call = Effect.fn(function* (scope: McpInvocationScope) {
      yield* tick;
      return identityOf((yield* callerRunFields(lookup, scope)).fwaiRun);
    });

    /** The calling run delegates a task, carrying what the MCP request was held to. */
    const delegate = Effect.fn(function* (
      parentRun: OrchestrationV2Run,
      held: Record<string, unknown> = {},
    ) {
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make(`delegate:${key}`),
        parentThreadId: parentRun.threadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "look around",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
        ...held,
      });
      const childThreadId = (yield* orchestrator.getThreadProjection(parentRun.threadId))
        .subagents[0]!.childThreadId!;
      const childRun = yield* start(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!,
      );
      return { childThreadId, childRun };
    });

    return { orchestrator, createThread, send, start, complete, issue, call, delegate };
  });

/** What waits for the bot's owner for this caller, held as a group run. */
const ownerApproved = (fwaiRun: unknown) =>
  ["secret_list", "request_secret", "t3_thread_launch"].filter(
    (name) =>
      groupChatOffers("fwai_chat_history", { thread: undefined, fwaiRun } as never) &&
      asksOwner(name, {}, { thread: undefined, fwaiRun } as never),
  );

it.effect("R87: the owner's next turn on a credential that served a group run is restricted", () =>
  Effect.gen(function* () {
    const h = yield* harness("same-credential");
    const threadId = ThreadIds.make("thread:taint-same");
    yield* h.createThread(threadId);
    const credential = yield* h.issue(threadId);
    const groupRun = yield* h.send(threadId, "group", { group: true });
    // The group run ends without calling a tool; the owner then talks in the same conversation.
    yield* h.complete(groupRun);
    const ownerRun = yield* h.send(threadId, "owner");
    assert.strictEqual(ownerRun.originBotDeliveryId, undefined);
    assert.strictEqual(ownerRun.providerThreadId, groupRun.providerThreadId);
    assert.notStrictEqual(
      credential.thread?.providerSessionId,
      (yield* h.orchestrator.getThreadProjection(threadId)).providerThreads[0]?.providerSessionId,
    );

    const fwaiRun = yield* h.call(credential);
    assert.strictEqual(fwaiRun?.originBotDeliveryId, "delivery-taint");
    assert.strictEqual(fwaiRun?.botDeliveryId, undefined, "the owner's run does not answer");
    assert.strictEqual(fwaiRun?.groupChat?.runtimeMode, "approval-required");
    assert.deepStrictEqual(ownerApproved(fwaiRun), [
      "secret_list",
      "request_secret",
      "t3_thread_launch",
    ]);
  }).pipe(Effect.provide(layerRuntime)),
);

it.effect("R87: a continuation on a new credential, without /clear, stays restricted", () =>
  Effect.gen(function* () {
    const h = yield* harness("continuation");
    const threadId = ThreadIds.make("thread:taint-continuation");
    yield* h.createThread(threadId);
    yield* h.issue(threadId);
    const groupRun = yield* h.send(threadId, "group", { group: true });
    yield* h.complete(groupRun);
    // The session restarts (a new credential) and resumes the same conversation.
    const resumed = yield* h.issue(threadId);
    yield* h.send(threadId, "owner");
    const fwaiRun = yield* h.call(resumed);
    assert.strictEqual(fwaiRun?.originBotDeliveryId, "delivery-taint");
    assert.strictEqual(fwaiRun?.groupChat?.runtimeMode, "approval-required");
  }).pipe(Effect.provide(layerRuntime)),
);

it.effect(
  "R87: a native subagent the group run left calling stays restricted after the owner's /clear",
  () =>
    Effect.gen(function* () {
      const h = yield* harness("native-subagent");
      const threadId = ThreadIds.make("thread:taint-native-subagent");
      yield* h.createThread(threadId);
      // The group run's subagent holds the credential issued while the group run ran.
      const groupRun = yield* h.send(threadId, "group", { group: true });
      const subagent = yield* h.issue(threadId, true);
      yield* h.complete(groupRun);
      yield* h.send(threadId, "owner", { clear: true });
      const fwaiRun = yield* h.call(subagent);
      assert.strictEqual(fwaiRun?.originBotDeliveryId, "delivery-taint");
    }).pipe(Effect.provide(layerRuntime)),
);

it.effect(
  "R87: a delegated child of a group run stays restricted for the owner's later turns there",
  () =>
    Effect.gen(function* () {
      const h = yield* harness("delegated");
      const threadId = ThreadIds.make("thread:taint-delegating");
      yield* h.createThread(threadId);
      const groupRun = yield* h.send(threadId, "group", { group: true });
      yield* h.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:taint"),
        parentThreadId: threadId,
        parentRunId: groupRun.id,
        parentNodeId: groupRun.rootNodeId!,
        task: "look around",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const childThreadId = (yield* h.orchestrator.getThreadProjection(threadId)).subagents[0]!
        .childThreadId!;
      const childCredential = yield* h.issue(childThreadId, true);
      const childRun = yield* h.start(
        (yield* h.orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!,
      );
      assert.strictEqual(childRun.originBotDeliveryId, "delivery-taint");
      yield* h.complete(childRun);
      // The owner talks to the child afterwards, in the conversation the group's work used.
      const ownerRun = yield* h.send(childThreadId, "owner-in-child");
      assert.strictEqual(ownerRun.originBotDeliveryId, undefined);
      const fwaiRun = yield* h.call(childCredential);
      assert.strictEqual(fwaiRun?.originBotDeliveryId, "delivery-taint");
      assert.strictEqual(fwaiRun?.botDeliveryId, undefined);
    }).pipe(Effect.provide(layerRuntime)),
);

it.effect("R87: after /clear, a fresh credential is the owner's again", () =>
  Effect.gen(function* () {
    const h = yield* harness("fresh");
    const threadId = ThreadIds.make("thread:taint-fresh");
    yield* h.createThread(threadId);
    yield* h.issue(threadId);
    const groupRun = yield* h.send(threadId, "group", { group: true });
    yield* h.complete(groupRun);
    // `/clear` starts a fresh provider session with a new credential.
    const ownerRun = yield* h.send(threadId, "owner", { clear: true });
    const fresh = yield* h.issue(threadId);
    assert.strictEqual(ownerRun.freshContext, true);
    assert.isUndefined(yield* h.call(fresh));
  }).pipe(Effect.provide(layerRuntime)),
);

it.effect("R87: a thread no group run touched is the owner's", () =>
  Effect.gen(function* () {
    const h = yield* harness("untouched");
    const threadId = ThreadIds.make("thread:taint-untouched");
    yield* h.createThread(threadId);
    const credential = yield* h.issue(threadId);
    yield* h.send(threadId, "owner");
    assert.isUndefined(yield* h.call(credential));
  }).pipe(Effect.provide(layerRuntime)),
);

it.effect("R138: a group-tainted owner turn's delegated child stays on the group allowlist", () =>
  Effect.gen(function* () {
    const h = yield* harness("delegate-group-taint");
    const threadId = ThreadIds.make("thread:delegate-group-taint");
    yield* h.createThread(threadId);
    const credential = yield* h.issue(threadId);
    yield* h.complete(yield* h.send(threadId, "group", { group: true }));
    const ownerRun = yield* h.send(threadId, "owner");
    const fwaiRun = yield* h.call(credential);
    assert.strictEqual(fwaiRun?.originBotDeliveryId, "delivery-taint");

    const { childThreadId, childRun } = yield* h.delegate(
      ownerRun,
      callerRunIdentity(ownerRun, { fwaiRun }),
    );
    assert.strictEqual(childRun.originBotDeliveryId, "delivery-taint");
    assert.strictEqual(childRun.botDeliveryId, undefined, "a child does not answer the group");
    const childCaller = yield* h.call(yield* h.issue(childThreadId, true));
    assert.strictEqual(childCaller?.originBotDeliveryId, "delivery-taint");
    assert.deepStrictEqual(ownerApproved(childCaller), [
      "secret_list",
      "request_secret",
      "t3_thread_launch",
    ]);
  }).pipe(Effect.provide(layerRuntime)),
);

it.effect("R138: a collaborator-tainted owner turn's delegated child keeps the account", () =>
  Effect.gen(function* () {
    const h = yield* harness("delegate-collaborator-taint");
    const threadId = ThreadIds.make("thread:delegate-collaborator-taint");
    yield* h.createThread(threadId);
    const credential = yield* h.issue(threadId);
    const collaborator = {
      actingAccountId: "account:bob",
      runtimeModeCeiling: "approval-required" as const,
    };
    yield* h.complete(yield* h.send(threadId, "collaborator", { account: collaborator }));
    const ownerRun = yield* h.send(threadId, "owner");
    assert.strictEqual(ownerRun.actingAccountId, undefined);
    const fwaiRun = yield* h.call(credential);
    assert.deepStrictEqual(fwaiRun, collaborator);

    const { childThreadId, childRun } = yield* h.delegate(
      ownerRun,
      callerRunIdentity(ownerRun, { fwaiRun }),
    );
    assert.strictEqual(childRun.actingAccountId, "account:bob");
    assert.strictEqual(childRun.runtimeModeCeiling, "approval-required");
    const childCaller = yield* h.call(yield* h.issue(childThreadId, true));
    assert.isTrue(isOtherAccountRun({ fwaiRun: childCaller } as never));
  }).pipe(Effect.provide(layerRuntime)),
);

it.effect("R138 (gap 3): the owner's own group run delegates a child that stays the group's", () =>
  Effect.gen(function* () {
    const h = yield* harness("delegate-owner-group");
    const threadId = ThreadIds.make("thread:delegate-owner-group");
    yield* h.createThread(threadId);
    // The owner @-ed the bot: a group run with no account of its own.
    const groupRun = yield* h.send(threadId, "group", {
      account: {
        originBotDeliveryId: "delivery-owner",
        botDeliveryId: "delivery-owner",
        runtimeModeCeiling: "approval-required",
      },
    });
    assert.strictEqual(groupRun.actingAccountId, undefined);
    assert.strictEqual(groupRun.originBotDeliveryId, "delivery-owner");
    const { childRun } = yield* h.delegate(groupRun);
    assert.strictEqual(childRun.originBotDeliveryId, "delivery-owner");
    assert.strictEqual(childRun.botDeliveryId, undefined);
    assert.strictEqual(childRun.runtimeModeCeiling, "approval-required");
  }).pipe(Effect.provide(layerRuntime)),
);
