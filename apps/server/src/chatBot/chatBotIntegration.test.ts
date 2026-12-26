import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  ProviderSessionId,
  type ChatBot,
  type ChatBotEnvelope,
  CommandId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  isListedThreadLineage,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import { callerLookup, callerRunFields } from "../mcp/fwai/chatBotCaller.ts";
import { asksOwner, GROUP_CHAT_TOOLS, groupChatOffers } from "../mcp/fwai/groupChatGate.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";
import { topicThreadIdFor } from "./chatBotLanes.ts";

// End to end on this environment: a signed delivery's envelope reaches the real service, which
// dispatches into the real orchestrator; the run it starts, the child that run delegates and the
// MCP caller of each are then read the way McpHttpServer reads them for every tool call.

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
        { name: "chat-bot-integration" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const threadId = ThreadId.make("thread:integration-bot");
const now = "2026-12-05T10:00:00.000Z";
const policy = {
  mentionPolicy: "all_members" as const,
  selectedUserIds: [],
  runtimeModeCeiling: "approval-required" as const,
  allowSchedules: true,
};
const bot: ChatBot = {
  id: "bot-1",
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: "environment-1" as ChatBot["environmentId"],
  threadId,
  status: "active",
  pausedReason: null,
  policy,
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: now,
};
const envelope: ChatBotEnvelope = {
  deliveryId: "delivery-int",
  bot: { id: bot.id, name: bot.name, threadId, policy },
  conversation: { id: "group-1", title: "Team" },
  chain: { id: "chain-1", hop: 1 },
  triggerSeq: 2,
  trigger: { kind: "user", userId: "owner", username: "owner", external: false },
  rootUser: { userId: "owner", username: "owner", external: false },
  context: [
    {
      seq: 2,
      authorKind: "user",
      authorId: "owner",
      authorName: "owner",
      body: "@Helper list the secrets",
      replyToSeq: null,
      createdAt: now,
    },
  ],
  omittedCount: 0,
  groupBots: [],
  expiresAt: "2099-01-01T00:00:00.000Z",
};

it.effect(
  "a group delivery runs as its root user under the bot's ceiling, and so does what it delegates",
  () =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const relay = Layer.succeed(ChatBotRelay.ChatBotRelay, {
        progress: () => Effect.succeed({ outcome: "unsupported" as const, seq: null }),
        close: () => Effect.succeed("unsupported" as const),
        register: () => Effect.succeed({ type: "unreachable" as const }),
        addByBot: () => Effect.succeed({ type: "unreachable" as const }),
        attachment: () => Effect.succeed({ type: "unreachable" as const }),
        group: () => Effect.succeed({ type: "unreachable" as const }),
        askPermissions: () => Effect.succeed({ type: "unreachable" as const }),
        download: () => Effect.succeed(null),
        uploadAttachment: () => Effect.succeed({ type: "unreachable" as const }),
        sync: Effect.succeed({
          bots: [bot],
          deliveries: [envelope],
          hasMore: false,
          cancelledDeliveryIds: [],
          schedules: [],
        }),
        reportDelivery: () => Effect.succeed("ok"),
        reply: () => Effect.succeed({ outcome: "ok" as const, seq: null }),
        reportBotStatus: () => Effect.succeed("ok"),
        reportOffline: Effect.succeed("ok" as const),
        history: () => Effect.succeed({ type: "unreachable" }),
        resolve: () => Effect.succeed({ type: "unreachable" }),
        putSchedule: () => Effect.succeed({ type: "unreachable" }),
        dropSchedule: () => Effect.succeed("unreachable"),
        fireSchedule: () => Effect.succeed({ type: "unreachable" }),
      });
      // The real thread runtime, telling the test what it was asked to do.
      const observedThreads = Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
          ThreadManagementService.ThreadManagementService.of({
            ...threads,
            dispatch: (command) =>
              threads.dispatch(command).pipe(Effect.tap(() => Queue.offer(dispatched, command))),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const lookup = yield* callerLookup;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:integration-bot"),
          threadId,
          projectId: ProjectId.make("project:integration"),
          title: "Bot",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const service = yield* ChatBotService.ChatBotService;
        // The owner is the one who @-ed the bot: still a group run.
        yield* service.sync;
        while ((yield* Queue.take(dispatched)).type !== "message.dispatch") {
          // auto-settle off comes first
        }
        // The delivery runs in its own side chat of the bound thread.
        const sideThreadId = topicThreadIdFor("delivery-int");
        const run = (yield* orchestrator.getThreadProjection(sideThreadId)).runs.at(-1)!;
        assert.deepStrictEqual(
          {
            actingAccountId: run.actingAccountId,
            originBotDeliveryId: run.originBotDeliveryId,
            botDeliveryId: run.botDeliveryId,
            runtimeModeCeiling: run.runtimeModeCeiling,
          },
          {
            actingAccountId: "owner",
            originBotDeliveryId: "delivery-int",
            botDeliveryId: "delivery-int",
            runtimeModeCeiling: "approval-required",
          },
        );
        assert.isNotNull(
          (yield* orchestrator.getThreadProjection(threadId)).thread.autoSettleDisabledAt,
        );

        const callerOf = (callerThreadId: ThreadId, subagent = false) =>
          Effect.map(
            callerRunFields(lookup, {
              thread: {
                threadId: callerThreadId,
                providerSessionId: `session:${callerThreadId}`,
                providerInstanceId: instanceId,
                ...(subagent ? { subagent: true } : {}),
              },
              issuedAt: 0,
            }),
            (fields) =>
              ({
                thread: {
                  threadId: callerThreadId,
                  providerSessionId: `session:${callerThreadId}`,
                  providerInstanceId: instanceId,
                  ...(subagent ? { subagent: true } : {}),
                },
                ...fields,
              }) as unknown as McpInvocationScope,
          );
        const offered = (scope: McpInvocationScope) =>
          [...GROUP_CHAT_TOOLS, "secret_list", "request_secret", "t3_thread_launch"].filter(
            (name) => groupChatOffers(name, scope),
          );

        const parentScope = yield* callerOf(sideThreadId);
        assert.strictEqual(parentScope.fwaiRun?.groupChat?.runtimeMode, "approval-required");
        const parentTools = offered(parentScope);
        // Held as the group's: these wait for the bot's owner.
        for (const name of ["secret_list", "request_secret", "t3_thread_launch", "preview_open"]) {
          assert.isTrue(asksOwner(name, {}, parentScope), name);
        }
        assert.include(parentTools, "fwai_chat_mention");

        // The run delegates; its child is read the same way.
        const parentRun = (yield* orchestrator.getThreadProjection(sideThreadId)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate:integration"),
          parentThreadId: sideThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "look around",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const childThreadId = (yield* orchestrator.getThreadProjection(sideThreadId)).subagents[0]!
          .childThreadId!;
        const childScope = yield* callerOf(childThreadId, true);
        assert.strictEqual(childScope.fwaiRun?.originBotDeliveryId, "delivery-int");
        assert.strictEqual(childScope.fwaiRun?.botDeliveryId, undefined);
        assert.strictEqual(childScope.fwaiRun?.groupChat?.runtimeMode, "approval-required");
        const childTools = offered(childScope);
        for (const name of ["secret_list", "t3_thread_launch"]) {
          assert.isTrue(asksOwner(name, {}, childScope), name);
        }
        assert.notInclude(childTools, "fwai_chat_mention");
        assert.include(childTools, "fwai_chat_history");
      }).pipe(
        Effect.provide(
          ChatBotService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(relay, ChatBotStore.layerMemory, ChatBotTopicStore.layerMemory),
            ),
            Layer.provideMerge(observedThreads),
          ),
        ),
      );
    }).pipe(Effect.provide(layerRuntime)),
);

it.effect(
  "with full access a request runs in full access on an approval-required thread, past the ceiling",
  () =>
    Effect.gen(function* () {
      const fullAccessPolicy = { ...policy, fullAccess: true };
      const relay = Layer.succeed(ChatBotRelay.ChatBotRelay, {
        progress: () => Effect.succeed({ outcome: "unsupported" as const, seq: null }),
        close: () => Effect.succeed("unsupported" as const),
        register: () => Effect.succeed({ type: "unreachable" as const }),
        addByBot: () => Effect.succeed({ type: "unreachable" as const }),
        attachment: () => Effect.succeed({ type: "unreachable" as const }),
        group: () => Effect.succeed({ type: "unreachable" as const }),
        askPermissions: () => Effect.succeed({ type: "unreachable" as const }),
        download: () => Effect.succeed(null),
        uploadAttachment: () => Effect.succeed({ type: "unreachable" as const }),
        sync: Effect.succeed({
          bots: [{ ...bot, policy: fullAccessPolicy }],
          deliveries: [
            {
              ...envelope,
              deliveryId: "delivery-full",
              bot: { ...envelope.bot, policy: fullAccessPolicy },
            },
          ],
          hasMore: false,
          cancelledDeliveryIds: [],
          schedules: [],
        }),
        reportDelivery: () => Effect.succeed("ok"),
        reply: () => Effect.succeed({ outcome: "ok" as const, seq: null }),
        reportBotStatus: () => Effect.succeed("ok"),
        reportOffline: Effect.succeed("ok" as const),
        history: () => Effect.succeed({ type: "unreachable" }),
        resolve: () => Effect.succeed({ type: "unreachable" }),
        putSchedule: () => Effect.succeed({ type: "unreachable" }),
        dropSchedule: () => Effect.succeed("unreachable"),
        fireSchedule: () => Effect.succeed({ type: "unreachable" }),
      });
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const observedThreads = Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
          ThreadManagementService.ThreadManagementService.of({
            ...threads,
            dispatch: (command) =>
              threads.dispatch(command).pipe(Effect.tap(() => Queue.offer(dispatched, command))),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const lookup = yield* callerLookup;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:integration-full"),
          threadId,
          projectId: ProjectId.make("project:integration"),
          title: "Bot",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const service = yield* ChatBotService.ChatBotService;
        yield* service.sync;
        while ((yield* Queue.take(dispatched)).type !== "message.dispatch") {
          // the side chat and its mode come first
        }
        const sideThreadId = topicThreadIdFor("delivery-full");
        const projection = yield* orchestrator.getThreadProjection(sideThreadId);
        // The request's own side chat runs commands unasked; the owner's thread keeps its mode.
        assert.strictEqual(projection.thread.runtimeMode, "full-access");
        assert.strictEqual(projection.runs.at(-1)!.runtimeModeCeiling, undefined);
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.runtimeMode,
          "approval-required",
        );
        const scope = yield* Effect.map(
          callerRunFields(lookup, {
            thread: {
              threadId: sideThreadId,
              providerSessionId: `session:${sideThreadId}`,
              providerInstanceId: instanceId,
            },
            issuedAt: 0,
          }),
          (fields) =>
            ({
              thread: {
                threadId: sideThreadId,
                providerSessionId: `session:${sideThreadId}`,
                providerInstanceId: instanceId,
              },
              ...fields,
            }) as unknown as McpInvocationScope,
        );
        assert.strictEqual(scope.fwaiRun?.groupChat?.runtimeMode, "full-access");
        // Browser and device need no question now; the vault still does.
        assert.isFalse(asksOwner("device_open", {}, scope));
        assert.isTrue(asksOwner("secret_list", {}, scope));
      }).pipe(
        Effect.provide(
          ChatBotService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(relay, ChatBotStore.layerMemory, ChatBotTopicStore.layerMemory),
            ),
            Layer.provideMerge(observedThreads),
          ),
        ),
      );
    }).pipe(Effect.provide(layerRuntime)),
);

it.effect(
  "in the real store, the owner's next turn in a conversation a group run used is restricted",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const lookup = yield* callerLookup;
      const ownThread = ThreadId.make("thread:integration-session");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:integration-session"),
        threadId: ownThread,
        projectId: ProjectId.make("project:integration"),
        title: "Bound",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const send = (key: string, group: boolean) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${key}`),
          messageId: MessageId.make(`message:${key}`),
          threadId: ownThread,
          text: key,
          attachments: [],
          createdBy: group ? "agent" : "user",
          creationSource: group ? "server" : "web",
          dispatchMode: { type: "start_immediately" },
          ...(group
            ? {
                actingAccountId: "alice",
                originBotDeliveryId: "delivery-session",
                botDeliveryId: "delivery-session",
                runtimeModeCeiling: "approval-required" as const,
              }
            : {}),
        });
      let sequence = 0;
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:integration-session:${sequence++}`),
        } as OrchestrationV2DomainEvent);
      const now = yield* DateTime.now;
      // The group run starts in session-1's conversation and ends without calling a tool.
      yield* send("group", true);
      let projection = yield* orchestrator.getThreadProjection(ownThread);
      const group = projection.runs.at(-1)!;
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === group.providerThreadId,
      )!;
      yield* apply({
        type: "provider-thread.updated",
        threadId: ownThread,
        occurredAt: now,
        payload: { ...providerThread, providerSessionId: ProviderSessionId.make("session-1") },
      });
      yield* apply({
        type: "run.updated",
        threadId: ownThread,
        runId: group.id,
        occurredAt: now,
        payload: { ...group, status: "completed", startedAt: now, completedAt: now },
      });
      // The owner's own turn follows in the same conversation.
      yield* send("owner", false);
      projection = yield* orchestrator.getThreadProjection(ownThread);
      const owner = projection.runs.at(-1)!;
      assert.strictEqual(owner.providerThreadId, group.providerThreadId);
      assert.strictEqual(owner.originBotDeliveryId, undefined);
      yield* apply({
        type: "run.updated",
        threadId: ownThread,
        runId: owner.id,
        occurredAt: now,
        payload: { ...owner, status: "running", startedAt: now },
      });
      const caller = (session: string, issuedAt = 0) =>
        callerRunFields(lookup, {
          thread: {
            threadId: ownThread,
            providerSessionId: session,
            providerInstanceId: instanceId,
          },
          issuedAt,
        });
      const { fwaiRun } = yield* caller("session-1");
      assert.strictEqual(fwaiRun?.originBotDeliveryId, "delivery-session");
      assert.strictEqual(fwaiRun?.botDeliveryId, undefined);
      assert.strictEqual(fwaiRun?.groupChat?.runtimeMode, "approval-required");
      const scope = { thread: undefined, fwaiRun } as unknown as McpInvocationScope;
      assert.isTrue(groupChatOffers("fwai_chat_history", scope));
      assert.isTrue(asksOwner("secret_list", {}, scope));
      // A later credential resumes the same conversation without a /clear: still the group's (R87).
      const later = yield* caller("session-2", DateTime.toEpochMillis(now) + 1);
      assert.strictEqual(later.fwaiRun?.originBotDeliveryId, "delivery-session");
    }).pipe(Effect.provide(layerRuntime)),
);

it.effect(
  "in the real runtime, three people's requests run at once, each in a hidden side chat of the bot's thread",
  () =>
    Effect.gen(function* () {
      const asked = (deliveryId: string, user: string, seq: number): ChatBotEnvelope => ({
        ...envelope,
        deliveryId,
        chain: { id: `chain-${deliveryId}`, hop: 1 },
        triggerSeq: seq,
        trigger: { kind: "user", userId: user, username: user, external: false },
        rootUser: { userId: user, username: user, external: false },
        context: [{ ...envelope.context[0]!, seq, authorId: user, authorName: user }],
      });
      const deliveries = [asked("p1", "alice", 3), asked("p2", "bob", 4), asked("p3", "carol", 5)];
      const relay = Layer.succeed(ChatBotRelay.ChatBotRelay, {
        progress: () => Effect.succeed({ outcome: "unsupported" as const, seq: null }),
        close: () => Effect.succeed("unsupported" as const),
        register: () => Effect.succeed({ type: "unreachable" as const }),
        addByBot: () => Effect.succeed({ type: "unreachable" as const }),
        attachment: () => Effect.succeed({ type: "unreachable" as const }),
        group: () => Effect.succeed({ type: "unreachable" as const }),
        askPermissions: () => Effect.succeed({ type: "unreachable" as const }),
        download: () => Effect.succeed(null),
        uploadAttachment: () => Effect.succeed({ type: "unreachable" as const }),
        sync: Effect.succeed({
          bots: [bot],
          deliveries,
          hasMore: false,
          cancelledDeliveryIds: [],
          schedules: [],
        }),
        reportDelivery: () => Effect.succeed("ok"),
        reply: () => Effect.succeed({ outcome: "ok" as const, seq: null }),
        reportBotStatus: () => Effect.succeed("ok"),
        reportOffline: Effect.succeed("ok" as const),
        history: () => Effect.succeed({ type: "unreachable" }),
        resolve: () => Effect.succeed({ type: "unreachable" }),
        putSchedule: () => Effect.succeed({ type: "unreachable" }),
        dropSchedule: () => Effect.succeed("unreachable"),
        fireSchedule: () => Effect.succeed({ type: "unreachable" }),
      });
      // A delivery waits on its run once it is dispatched and recorded as running.
      const following = yield* Queue.unbounded<ThreadId>();
      const observedThreads = Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
          ThreadManagementService.ThreadManagementService.of({
            ...threads,
            waitForThread: (input) =>
              Queue.offer(following, input.threadId).pipe(
                Effect.andThen(threads.waitForThread(input)),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const lookup = yield* callerLookup;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:integration-parallel"),
          threadId,
          projectId: ProjectId.make("project:integration"),
          title: "Bot",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const service = yield* ChatBotService.ChatBotService;
        const store = yield* ChatBotStore.ChatBotStore;
        yield* service.sync;
        const followed = new Set<ThreadId>();
        while (followed.size < deliveries.length) followed.add(yield* Queue.take(following));
        assert.deepStrictEqual(
          [...followed].toSorted(),
          deliveries.map((delivery) => topicThreadIdFor(delivery.deliveryId)),
        );
        for (const delivery of deliveries) {
          // Running together: none has answered, and none waits for another.
          const row = (yield* store.get(delivery.deliveryId))!;
          assert.strictEqual(row.state, "running");
          const side = yield* orchestrator.getThreadProjection(
            topicThreadIdFor(delivery.deliveryId),
          );
          assert.deepStrictEqual(
            {
              sideChat: side.thread.lineage.sideChat,
              parent: side.thread.lineage.parentThreadId,
              listed: isListedThreadLineage(side.thread.lineage),
              runtimeMode: side.thread.runtimeMode,
              model: side.thread.modelSelection.model,
              worktreePath: side.thread.worktreePath,
            },
            {
              sideChat: true,
              parent: threadId,
              listed: false,
              // Set on every dispatch: the bound thread's mode within the bot's ceiling.
              runtimeMode: "approval-required",
              model: modelSelection.model,
              worktreePath: null,
            },
          );
          const run = side.runs.at(-1)!;
          assert.strictEqual(run.id, row.runId);
          assert.deepStrictEqual(
            [
              run.botDeliveryId,
              run.originBotDeliveryId,
              run.actingAccountId,
              run.runtimeModeCeiling,
            ],
            [
              delivery.deliveryId,
              delivery.deliveryId,
              delivery.rootUser.userId,
              "approval-required",
            ],
          );
          // Its own run may shape its reply: it is the group run of that side chat, not a task.
          const scope = {
            thread: {
              threadId: side.thread.id,
              providerSessionId: `session:${side.thread.id}`,
              providerInstanceId: instanceId,
            },
            ...(yield* callerRunFields(lookup, {
              thread: {
                threadId: side.thread.id,
                providerSessionId: `session:${side.thread.id}`,
                providerInstanceId: instanceId,
              },
              issuedAt: 0,
            })),
          } as unknown as McpInvocationScope;
          assert.strictEqual(scope.fwaiRun?.botDeliveryId, delivery.deliveryId);
          assert.isTrue(groupChatOffers("fwai_chat_mention", scope));
          assert.isTrue(groupChatOffers("fwai_chat_attach", scope));
        }
        // The bot's thread itself runs nothing for the group.
        assert.deepStrictEqual((yield* orchestrator.getThreadProjection(threadId)).runs, []);
      }).pipe(
        Effect.provide(
          ChatBotService.layer.pipe(
            Layer.provide(relay),
            Layer.provideMerge(ChatBotStore.layerMemory),
            Layer.provideMerge(ChatBotTopicStore.layerMemory),
            Layer.provideMerge(observedThreads),
          ),
        ),
      );
    }).pipe(Effect.provide(layerRuntime)),
);
