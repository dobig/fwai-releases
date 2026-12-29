// fwai: the group AI and group schedule tools, through the same registration chain and gates as
// production. Bindings, requests and approvals stay on the server; what needs the owner's relay
// account goes to the client the message came from. Other accounts' and group runs reach none.
import { NEVER_FOR_BOTS } from "../../../../testkit/fwai/FwaiBotNever.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AuthSessionId,
  type ChatBotDeliverySummary,
  CommandId,
  FwaiChatBotBindError,
  type ChatBot,
  type ChatBotEnvelope,
  type ChatBotSchedule,
  DEFAULT_CHAT_BOT_POLICY,
  EnvironmentId,
  type FwaiClientGroupAiOperation,
  type FwaiGroupAiGroupView,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ChatBotBindings from "../../../chatBot/ChatBotBindings.ts";
import * as ChatBotSchedules from "../../../chatBot/ChatBotSchedules.ts";
import * as ChatBotService from "../../../chatBot/ChatBotService.ts";
import * as ChatBotStore from "../../../chatBot/ChatBotStore.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import { OrchestratorDispatchError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import { GROUP_CHAT_TOOLS } from "../groupChatGate.ts";
import * as GroupAiHandlers from "./handlers.ts";
import { GROUP_TASK_EDIT_NOTE, bindFailure } from "./handlers.ts";
import { GroupAiToolkit } from "./tools.ts";

const phone = { sessionId: AuthSessionId.make("session-phone") };
const environmentId = EnvironmentId.make("environment-group-ai");
const botThread = ThreadId.make("thread-group-ai-bot");
const sideChat = ThreadId.make("thread-group-ai-side-chat");
const childThread = ThreadId.make("thread-group-ai-child");
const approval = RuntimeRequestId.make("request:group-approval");
const childApproval = RuntimeRequestId.make("request:child-approval");
/** Pending in the same side chat, for another request of the topic. */
const otherApproval = RuntimeRequestId.make("request:other-delivery");

const botFor = (input: {
  readonly id: string;
  readonly conversationId: string;
  readonly name: string;
  readonly threadId: ThreadId;
}): ChatBot => ({
  ...input,
  ownerUserId: "user-owner",
  ownerUsername: "owner",
  environmentId,
  status: "active",
  pausedReason: null,
  policy: DEFAULT_CHAT_BOT_POLICY,
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: "2026-12-01T00:00:00.000Z",
});

const envelopeFor = (deliveryId: string, chainId: string): ChatBotEnvelope => ({
  deliveryId,
  bot: { id: "bot-1", name: "Helper", threadId: botThread, policy: DEFAULT_CHAT_BOT_POLICY },
  conversation: { id: "group-1", title: "Team" },
  chain: { id: chainId, hop: 1 },
  triggerSeq: 7,
  trigger: { kind: "user", userId: "user-alice", username: "alice", external: false },
  rootUser: { userId: "user-alice", username: "alice", external: false },
  context: [],
  omittedCount: 0,
  expiresAt: "2026-12-02T00:00:00.000Z",
});

interface PendingRequest {
  readonly id: RuntimeRequestId;
  readonly threadId: ThreadId;
  /** As the provider reports it: group chat MCP approvals leave it unset. */
  readonly supportsFeedback?: boolean;
  /** An MCP elicitation unless given. */
  readonly kind?: string;
}

/** The environment's group AIs and requests, the relay's view, and what the threads were sent. */
const world = {
  bots: [] as Array<ChatBot>,
  unbound: [] as Array<string>,
  rows: [] as Array<ChatBotStore.StoredDelivery>,
  pending: [] as Array<PendingRequest>,
  /** The kinds `allowForRun` was told to let through, per delivery. */
  allowed: [] as Array<readonly [string, string]>,
  /** ChatBotService's waiting map: what each delivery's own runs wait on. */
  waiting: new Map<string, Array<{ requestId: string; threadId: ThreadId }>>(),
  dispatched: [] as Array<Record<string, unknown>>,
  schedules: [] as Array<ChatBotSchedule>,
  failed: [] as Array<ChatBotDeliverySummary>,
  edits: [] as Array<Record<string, unknown>>,
};

const rowFor = (deliveryId: string, chainId: string, state: ChatBotStore.ChatBotLocalState) => ({
  deliveryId,
  botId: "bot-1",
  threadId: botThread,
  state,
  envelope: envelopeFor(deliveryId, chainId),
  mentionBotIds: null,
  attachments: null,
  uploadsLeft: null,
  runId: null,
  updatedAt: "2026-12-01T00:01:00.000Z",
  background: null,
  progressRounds: [],
  nextReportAt: null,
  reportsSent: 0,
});

const reset = () => {
  world.bots = [
    botFor({ id: "bot-1", conversationId: "group-1", name: "Helper", threadId: botThread }),
  ];
  world.unbound = [];
  world.rows = [
    rowFor("delivery-1", "chain-1", "waiting"),
    rowFor("delivery-2", "chain-2", "running"),
  ];
  world.pending = [
    { id: approval, threadId: sideChat },
    { id: otherApproval, threadId: sideChat },
  ];
  world.waiting = new Map([["delivery-1", [{ requestId: approval, threadId: sideChat }]]]);
  world.dispatched = [];
  world.allowed = [];
  world.edits = [];
  world.failed = [
    {
      id: "delivery-failed",
      botId: "bot-1",
      chainId: "chain-9",
      hop: 1,
      triggerSeq: 9,
      rootUserId: "user-alice",
      state: "failed",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:02:00.000Z",
      failure: { reason: "model_error" },
    },
  ];
  world.schedules = [
    {
      id: "task-1",
      botId: "bot-1",
      creatorUserId: "user-alice",
      name: "Daily digest",
      schedule: "daily 09:00",
      enabled: true,
      nextAt: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
      prompt: "Summarize the day.",
      confirmedAt: null,
      confirmedBy: null,
    },
  ];
};

const inMemory = <I, S>(tag: Context.Key<I, S>, members: Partial<S>) =>
  Layer.succeed(tag, members as S);

const stateNow = Effect.sync(() => ({
  relayLinked: true,
  tunnel: true,
  bots: world.bots.filter((bot) => bot.status !== "removed"),
}));

const layerGroupServices = Layer.mergeAll(
  inMemory(ChatBotBindings.ChatBotBindings, {
    state: stateNow,
    changes: Stream.empty,
    bind: (input) =>
      input.conversationId === "group-dissolved" || input.conversationId === "group-down"
        ? Effect.fail(
            new FwaiChatBotBindError({
              reason:
                input.conversationId === "group-dissolved" ? "dissolved" : "relay_unavailable",
            }),
          )
        : Effect.sync(() => {
            const bot = botFor({
              id: `bot-${world.bots.length + 1}`,
              conversationId: input.conversationId,
              name: input.name,
              threadId:
                input.thread.kind === "existing"
                  ? input.thread.threadId
                  : ThreadId.make(`chat-bot-in-${input.thread.projectId}`),
            });
            const bound = { ...bot, policy: input.policy ?? bot.policy };
            world.bots.push(bound);
            return bound;
          }),
    unbind: (input) =>
      Effect.sync(() => {
        world.unbound.push(input.botId);
        world.bots = world.bots.map((bot) =>
          bot.id === input.botId ? { ...bot, status: "removed" as const } : bot,
        );
      }).pipe(Effect.andThen(stateNow)),
    deliveryThread: (input) =>
      Effect.succeed({ threadId: input.deliveryId === "delivery-1" ? sideChat : null }),
  }),
  inMemory(ChatBotStore.ChatBotStore, {
    open: Effect.sync(() => world.rows),
    get: (deliveryId) => Effect.sync(() => world.rows.find((row) => row.deliveryId === deliveryId)),
    bots: Effect.sync(() => world.bots as never),
  }),
  inMemory(ChatBotService.ChatBotService, {
    waitingRequests: (deliveryId) => Effect.sync(() => world.waiting.get(deliveryId) ?? []),
    allowForRun: (deliveryId, kind) =>
      Effect.sync(() => {
        world.allowed.push([deliveryId, kind]);
        return true;
      }),
  }),
  inMemory(ChatBotSchedules.ChatBotSchedules, {
    groupTaskIds: Effect.sync(() => new Set(world.schedules.map((task) => task.id))),
  }),
  inMemory(OrchestratorMcpService.OrchestratorMcpService, {
    updateScheduledTask: (_scope, input) =>
      Effect.sync(() => {
        world.edits.push(input as never);
        return {
          scheduledTaskId: input.scheduledTaskId,
          title: "Daily digest",
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
          enabled: true,
          projectId: ProjectId.make("project-group-ai"),
          boundThreadId: botThread,
          freshSession: false,
          sendMode: "queue",
          schedule: input.schedule ?? { type: "interval", everyMs: 86_400_000 },
          nextRunAt: null,
          lastRunStatus: "never",
        } as never;
      }),
  }),
);

/** A thread that runs below full access: it may read, not change, what these tools reach. */
const cautiousThread = ThreadId.make("thread-group-ai-cautious");

const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) =>
        Effect.succeed(
          liveThreadShell(id, id === cautiousThread ? { runtimeMode: "approval-required" } : {}),
        ),
      // A thread as approvals read it: its pending requests and how they may be answered.
      getProjectThreadRecords: (input) =>
        Effect.sync(
          () =>
            ({
              thread: liveThreadShell(input.threadId),
              runtimeRequests: world.pending
                .filter((request) => request.threadId === input.threadId)
                .map((request) => ({
                  id: request.id,
                  kind: request.kind ?? "mcp-elicitation",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: "session-side-chat",
                    ...(request.supportsFeedback === undefined
                      ? {}
                      : { supportsFeedback: request.supportsFeedback }),
                  },
                })),
              turnItems: [],
            }) as never,
        ),
      // The Orchestrator's rule: feedback only for a live approval that supports it.
      dispatch: (command) => {
        if (command.type !== "runtime-request.respond") return Effect.die("unexpected command");
        const request = world.pending.find((entry) => entry.id === command.requestId);
        if (command.feedback !== undefined && request?.supportsFeedback !== true) {
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: CommandId.make(command.commandId),
              commandType: command.type,
              cause: "Feedback requires a live approval that supports it and a decline decision.",
            }),
          );
        }
        return Effect.sync(() => {
          world.dispatched.push(command as never);
          world.pending = world.pending.filter((entry) => entry.id !== command.requestId);
          return { sequence: world.dispatched.length } as never;
        });
      },
    }),
  ),
).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "group-ai-tools" })));

const layerTool = () =>
  McpHttpServer.toolkitRegistration(GroupAiToolkit, GroupAiHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.mergeAll(FwaiClientActions.layer, layerThreads, layerGroupServices)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "group-ai-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "group-ai-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const threadId = ThreadId.make("thread-group-ai-owner");
const scopeOf = (
  fwaiRun?: FwaiCallerRun,
  thread = threadId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "session-group-ai-tool",
  thread: {
    threadId: thread,
    providerSessionId: "session-group-ai-tool",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const fromPhone = scopeOf({ originClientSessionId: phone.sessionId });
const fromSchedule = scopeOf();
const colleague = scopeOf({ actingAccountId: "user-bob" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId: botThread,
    projectId: ProjectId.make("project-group-ai"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: agentMcpToolName(name), arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    return result as McpSchema.CallToolResult;
  });

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

const ok = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  call(scope, name, args).pipe(
    Effect.map((result) => {
      expect(result.isError, text(result)).toBe(false);
      return result.structuredContent as Record<string, unknown>;
    }),
  );

/** The relay as the phone's account changes it, for one group; the phone merges a policy change. */
const applyOnRelay = (operation: FwaiClientGroupAiOperation) => {
  switch (operation.op) {
    case "update_bot": {
      const { paused, policy, ...rest } = operation.change;
      world.bots = world.bots.map((bot) =>
        bot.id !== operation.botId
          ? bot
          : {
              ...bot,
              ...rest,
              ...(policy === undefined
                ? {}
                : { policy: { ...bot.policy, ...policy } as ChatBot["policy"] }),
              ...(paused === undefined
                ? {}
                : {
                    status: paused ? ("paused" as const) : ("active" as const),
                    pausedReason: paused ? ("owner" as const) : null,
                  }),
            },
      );
      return;
    }
    case "cancel_delivery":
      world.rows = world.rows.filter((row) => row.deliveryId !== operation.deliveryId);
      return;
    case "retry_delivery":
      world.failed = world.failed.filter((delivery) => delivery.id !== operation.deliveryId);
      return;
    case "stop_chain":
      world.rows = world.rows.filter((row) => row.envelope.chain.id !== operation.chainId);
      return;
    case "schedule_enabled":
      world.schedules = world.schedules.map((task) =>
        task.id === operation.scheduleId ? { ...task, enabled: operation.enabled } : task,
      );
      return;
    case "schedule_confirm":
      world.schedules = world.schedules.map((task) =>
        task.id === operation.scheduleId && task.updatedAt === operation.updatedAt
          ? { ...task, confirmedAt: "2026-12-01T01:00:00.000Z", confirmedBy: "user-owner" }
          : task,
      );
      return;
    case "schedule_delete":
      world.schedules = world.schedules.filter((task) => task.id !== operation.scheduleId);
      return;
    default:
      return;
  }
};

const viewOf = (conversationId: string): FwaiGroupAiGroupView =>
  conversationId === "group-gone"
    ? {
        conversationId,
        bots: [],
        deliveries: [],
        failedDeliveries: [],
        schedules: [],
        error: "The relay refused it with this account (not_member).",
      }
    : {
        conversationId,
        bots: world.bots.filter((bot) => bot.conversationId === conversationId),
        deliveries: [],
        failedDeliveries: conversationId === "group-1" ? world.failed : [],
        schedules: conversationId === "group-1" ? world.schedules : [],
      };

/** The phone serving in the test's scope, answering as its chat service would. */
const servePhone = (asked: Array<FwaiClientGroupAiOperation>) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(phone, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        if (request.request.action !== "group_ai") return;
        const operation = request.request.operation;
        asked.push(operation);
        applyOnRelay(operation);
        const conversationIds =
          operation.op === "read" ? operation.conversationIds : [operation.conversationId];
        yield* actions.respond(phone, {
          requestId: request.requestId,
          outcome: {
            type: "ok",
            result: { action: "group_ai", groups: conversationIds.map(viewOf) },
          },
        });
      }),
    ).pipe(Effect.forkScoped);
  });

it("maps bind refusals the caller can act on to invalid requests", () => {
  expect(bindFailure(new FwaiChatBotBindError({ reason: "name_taken" })).code).toBe(
    "invalid_request",
  );
  expect(bindFailure(new FwaiChatBotBindError({ reason: "relay_unavailable" })).code).toBe(
    "orchestration_error",
  );
  expect(bindFailure(new FwaiChatBotBindError({ reason: "failed" })).code).toBe(
    "orchestration_error",
  );
});

it.effect("lists, binds and unbinds group AIs on the server", () => {
  const asked: Array<FwaiClientGroupAiOperation> = [];
  return Effect.gen(function* () {
    reset();
    for (const tool of ["fwai_group_ai", "fwai_group_schedules"]) {
      expect(FWAI_MCP_TOOLS.has(tool)).toBe(true);
      expect(GROUP_CHAT_TOOLS.has(tool)).toBe(false);
    }
    expect(agentMcpToolName("fwai_group_ai")).toBe("fwai_code_group_ai");
    expect(agentMcpToolName("fwai_group_schedules")).toBe("fwai_code_group_schedules");
    yield* servePhone(asked);

    // No app started this run: what this environment holds, and why the relay's view is missing.
    const listed = yield* ok(fromSchedule, "fwai_group_ai", { action: "list" });
    expect(listed).toMatchObject({
      action: "list",
      list: {
        relayLinked: true,
        bots: [
          {
            id: "bot-1",
            status: "active",
            requests: [
              { deliveryId: "delivery-1", chainId: "chain-1", state: "waiting" },
              { deliveryId: "delivery-2", state: "running" },
            ],
          },
        ],
        relayNote: expect.stringContaining("not started by a message"),
      },
    });
    expect((listed.list as Record<string, unknown>).relay).toBeUndefined();
    expect(asked).toEqual([]);

    const bound = yield* ok(fromPhone, "fwai_group_ai", {
      action: "bind",
      conversationId: "group-2",
      name: "Reviewer",
      threadId: "thread-reviewer",
      policy: { mentionPolicy: "org_members_only", fullAccess: true },
    });
    expect(bound).toMatchObject({
      action: "bind",
      bot: {
        id: "bot-2",
        conversationId: "group-2",
        threadId: "thread-reviewer",
        policy: { ...DEFAULT_CHAT_BOT_POLICY, mentionPolicy: "org_members_only", fullAccess: true },
      },
    });
    const fresh = yield* ok(fromPhone, "fwai_group_ai", {
      action: "bind",
      conversationId: "group-3",
      name: "Planner",
      projectId: "project-group-ai",
    });
    expect(fresh).toMatchObject({
      bot: { conversationId: "group-3", threadId: "chat-bot-in-project-group-ai" },
    });

    const unbound = yield* ok(fromPhone, "fwai_group_ai", { action: "unbind", botId: "bot-2" });
    expect(world.unbound).toEqual(["bot-2"]);
    expect((unbound.list as { bots: Array<{ id: string }> }).bots.map((bot) => bot.id)).toEqual([
      "bot-1",
      "bot-3",
    ]);

    const twoThreads = yield* call(fromPhone, "fwai_group_ai", {
      action: "bind",
      conversationId: "group-2",
      name: "Reviewer",
      threadId: "thread-reviewer",
      projectId: "project-group-ai",
    });
    expect(text(twoThreads)).toContain("`threadId` of an existing thread or `projectId`");
    const dissolved = yield* call(fromPhone, "fwai_group_ai", {
      action: "bind",
      conversationId: "group-dissolved",
      name: "Late",
      threadId: "thread-late",
    });
    expect(text(dissolved)).toContain("dissolved");
    const down = yield* call(fromPhone, "fwai_group_ai", {
      action: "bind",
      conversationId: "group-down",
      name: "Late",
      threadId: "thread-late",
    });
    expect(text(down)).toContain("relay_unavailable");
    // Binding never asks the app; the list after it reads the relay's view through it.
    expect(asked.every((operation) => operation.op === "read")).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect(
  "list adds the relay's view, failed requests included, which retry_delivery takes",
  () => {
    const asked: Array<FwaiClientGroupAiOperation> = [];
    return Effect.gen(function* () {
      reset();
      yield* servePhone(asked);
      const listed = yield* ok(fromPhone, "fwai_group_ai", { action: "list" });
      expect(asked).toEqual([{ op: "read", conversationIds: ["group-1"] }]);
      expect(listed).toMatchObject({
        list: {
          relay: [
            {
              conversationId: "group-1",
              failedDeliveries: [{ id: "delivery-failed", failure: { reason: "model_error" } }],
            },
          ],
        },
      });
      // Not held here, so the group comes from the relay's view.
      const retried = yield* ok(fromPhone, "fwai_group_ai", {
        action: "retry_delivery",
        deliveryId: "delivery-failed",
        conversationId: "group-1",
      });
      expect(asked[1]).toEqual({
        op: "retry_delivery",
        conversationId: "group-1",
        deliveryId: "delivery-failed",
      });
      expect(retried).toMatchObject({ group: { conversationId: "group-1", failedDeliveries: [] } });
    }).pipe(Effect.scoped, Effect.provide(layerTool()));
  },
);

it.effect("changes, pauses and resumes an AI in the client the message came from", () => {
  const asked: Array<FwaiClientGroupAiOperation> = [];
  return Effect.gen(function* () {
    reset();
    yield* servePhone(asked);
    const updated = yield* ok(fromPhone, "fwai_group_ai", {
      action: "update",
      botId: "bot-1",
      name: "Helper 2",
      instructions: "Answer build questions.",
      instructionsPublic: false,
      policy: { runtimeModeCeiling: "approval-required", concurrentDeliveries: 12 },
    });
    // Only the fields given: the app merges them onto the AI as the relay has it.
    expect(asked[0]).toEqual({
      op: "update_bot",
      conversationId: "group-1",
      botId: "bot-1",
      change: {
        name: "Helper 2",
        instructions: "Answer build questions.",
        instructionsPublic: false,
        policy: {
          runtimeModeCeiling: "approval-required",
          concurrentDeliveries: 5,
          maxConcurrentDeliveries: 12,
        },
      },
    });
    expect(updated).toMatchObject({
      action: "update",
      group: { conversationId: "group-1", bots: [{ id: "bot-1", name: "Helper 2" }] },
    });
    // A second change keeps the first: it is merged onto the relay's policy, not a cached one.
    yield* ok(fromPhone, "fwai_group_ai", {
      action: "update",
      botId: "bot-1",
      policy: { mentionPolicy: "org_members_only" },
    });
    expect(world.bots[0]?.policy).toEqual({
      ...DEFAULT_CHAT_BOT_POLICY,
      runtimeModeCeiling: "approval-required",
      concurrentDeliveries: 5,
      maxConcurrentDeliveries: 12,
      mentionPolicy: "org_members_only",
    });

    const paused = yield* ok(fromPhone, "fwai_group_ai", { action: "pause", botId: "bot-1" });
    expect(paused).toMatchObject({
      group: { bots: [{ id: "bot-1", status: "paused", pausedReason: "owner" }] },
    });
    const resumed = yield* ok(fromPhone, "fwai_group_ai", { action: "resume", botId: "bot-1" });
    expect(resumed).toMatchObject({
      group: { bots: [{ id: "bot-1", status: "active", pausedReason: null }] },
    });
    expect(
      asked.slice(2).map((operation) => operation.op === "update_bot" && operation.change),
    ).toEqual([{ paused: true }, { paused: false }]);

    const nothing = yield* call(fromPhone, "fwai_group_ai", { action: "update", botId: "bot-1" });
    expect(text(nothing)).toContain("needs a field to change");
    const emptyPolicy = yield* call(fromPhone, "fwai_group_ai", {
      action: "update",
      botId: "bot-1",
      policy: {},
    });
    expect(text(emptyPolicy)).toContain("needs a field to change");
    const stranger = yield* call(fromPhone, "fwai_group_ai", { action: "pause", botId: "bot-9" });
    expect(text(stranger)).toContain("No group AI bot-9");
    world.bots = world.bots.map((bot) => ({ ...bot, status: "invalid" as const }));
    const invalid = yield* call(fromPhone, "fwai_group_ai", { action: "resume", botId: "bot-1" });
    expect(text(invalid)).toContain("bind a thread to the group again");
    expect(asked).toHaveLength(4);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("cancels, retries and stops requests through the client, finding their group", () => {
  const asked: Array<FwaiClientGroupAiOperation> = [];
  return Effect.gen(function* () {
    reset();
    yield* servePhone(asked);
    const opened = yield* ok(fromSchedule, "fwai_group_ai", {
      action: "open_delivery",
      deliveryId: "delivery-1",
    });
    expect(opened).toEqual({ action: "open_delivery", threadId: sideChat });

    const cancelled = yield* ok(fromPhone, "fwai_group_ai", {
      action: "cancel_delivery",
      deliveryId: "delivery-2",
    });
    expect(cancelled).toMatchObject({
      action: "cancel_delivery",
      group: { conversationId: "group-1" },
    });
    expect(world.rows.map((row) => row.deliveryId)).toEqual(["delivery-1"]);
    yield* ok(fromPhone, "fwai_group_ai", { action: "retry_delivery", deliveryId: "delivery-1" });
    yield* ok(fromPhone, "fwai_group_ai", { action: "stop_chain", chainId: "chain-1" });
    expect(world.rows).toEqual([]);
    const elsewhere = yield* ok(fromPhone, "fwai_group_ai", {
      action: "cancel_delivery",
      deliveryId: "delivery-9",
      conversationId: "group-3",
    });
    expect(elsewhere).toMatchObject({ group: { conversationId: "group-3" } });
    expect(asked).toEqual([
      { op: "cancel_delivery", conversationId: "group-1", deliveryId: "delivery-2" },
      { op: "retry_delivery", conversationId: "group-1", deliveryId: "delivery-1" },
      { op: "stop_chain", conversationId: "group-1", chainId: "chain-1" },
      { op: "cancel_delivery", conversationId: "group-3", deliveryId: "delivery-9" },
    ]);
    const unknown = yield* call(fromPhone, "fwai_group_ai", {
      action: "cancel_delivery",
      deliveryId: "delivery-9",
    });
    expect(text(unknown)).toContain("give `conversationId`");
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("approves and denies only what the delivery's own runs wait on, child threads too", () =>
  Effect.gen(function* () {
    reset();
    const approved = yield* ok(fromSchedule, "fwai_group_ai", {
      action: "approve",
      deliveryId: "delivery-1",
    });
    // The side chat also holds another request's approval; only this delivery's is answered.
    expect(approved).toEqual({ action: "approve", threadId: sideChat, requestId: approval });
    expect(world.dispatched).toMatchObject([
      {
        type: "runtime-request.respond",
        threadId: sideChat,
        requestId: approval,
        decision: "accept",
        createdBy: "agent",
      },
    ]);
    expect(world.pending.map((request) => request.id)).toEqual([otherApproval]);
    world.waiting.set("delivery-1", []);
    const none = yield* call(fromSchedule, "fwai_group_ai", {
      action: "approve",
      deliveryId: "delivery-1",
    });
    expect(text(none)).toContain("Nothing waits for your approval");

    // A delegated child of the request waits too, in its own thread.
    const own = RuntimeRequestId.make("request:group-approval-2");
    world.pending.push(
      { id: own, threadId: sideChat },
      { id: childApproval, threadId: childThread, supportsFeedback: true },
    );
    world.waiting.set("delivery-1", [
      { requestId: own, threadId: sideChat },
      { requestId: childApproval, threadId: childThread },
    ]);
    const which = yield* call(fromSchedule, "fwai_group_ai", {
      action: "deny",
      deliveryId: "delivery-1",
    });
    expect(text(which)).toContain("Give `requestId`");
    const child = yield* ok(fromSchedule, "fwai_group_ai", {
      action: "deny",
      deliveryId: "delivery-1",
      requestId: childApproval,
      feedback: "Not in this group.",
    });
    expect(child).toEqual({ action: "deny", threadId: childThread, requestId: childApproval });
    expect(world.dispatched[1]).toMatchObject({
      threadId: childThread,
      decision: "decline",
      feedback: "Not in this group.",
    });
    // A group chat MCP approval takes no feedback: declined without it, and the agent is told.
    const plain = yield* ok(fromSchedule, "fwai_group_ai", {
      action: "deny",
      deliveryId: "delivery-1",
      requestId: own,
      feedback: "No.",
    });
    expect(plain).toMatchObject({ requestId: own, note: expect.stringContaining("no feedback") });
    expect(world.dispatched[2]).toMatchObject({ requestId: own, decision: "decline" });
    expect(world.dispatched[2]?.feedback).toBeUndefined();

    const notWaiting = yield* call(fromSchedule, "fwai_group_ai", {
      action: "approve",
      deliveryId: "delivery-2",
    });
    expect(text(notWaiting)).toContain("not waiting for your approval");
    expect(world.dispatched).toHaveLength(3);
  }).pipe(Effect.scoped, Effect.provide(layerTool())),
);

it.effect("approves for the run: the request's other waiting approvals of that kind too", () =>
  Effect.gen(function* () {
    reset();
    const second = RuntimeRequestId.make("request:group-approval-2");
    const command = RuntimeRequestId.make("request:group-command");
    world.pending.push(
      { id: second, threadId: childThread },
      { id: command, threadId: sideChat, kind: "command" },
    );
    world.waiting.set("delivery-1", [
      { requestId: approval, threadId: sideChat },
      { requestId: second, threadId: childThread },
      { requestId: command, threadId: sideChat },
    ]);
    const approved = yield* ok(fromSchedule, "fwai_group_ai", {
      action: "approve_for_run",
      deliveryId: "delivery-1",
      requestId: approval,
    });
    expect(approved).toEqual({
      action: "approve_for_run",
      threadId: sideChat,
      requestId: approval,
    });
    expect(world.allowed).toEqual([["delivery-1", "mcp-elicitation"]]);
    expect(world.dispatched).toMatchObject([
      { threadId: sideChat, requestId: approval, decision: "accept" },
      { threadId: childThread, requestId: second, decision: "accept" },
    ]);
    // Another kind, and another request's approval in the same side chat, still wait.
    expect(world.pending.map((request) => request.id)).toEqual([otherApproval, command]);
  }).pipe(Effect.scoped, Effect.provide(layerTool())),
);

it.effect("lists, turns off and on, confirms and deletes group tasks through the client", () => {
  const asked: Array<FwaiClientGroupAiOperation> = [];
  return Effect.gen(function* () {
    reset();
    yield* servePhone(asked);
    world.bots.push(
      botFor({ id: "bot-gone", conversationId: "group-gone", name: "Old", threadId: botThread }),
    );
    const listed = yield* ok(fromPhone, "fwai_group_schedules", { action: "list" });
    expect(asked[0]).toEqual({ op: "read", conversationIds: ["group-1", "group-gone"] });
    // A group the account cannot read any more is reported, not fatal.
    expect(listed).toMatchObject({
      action: "list",
      groups: [
        {
          conversationId: "group-1",
          bots: [{ id: "bot-1", name: "Helper" }],
          schedules: [{ id: "task-1", enabled: true, confirmedAt: null }],
        },
        {
          conversationId: "group-gone",
          schedules: [],
          error: expect.stringContaining("not_member"),
        },
      ],
    });
    const target = { botId: "bot-1", scheduleId: "task-1" };
    const off = yield* ok(fromPhone, "fwai_group_schedules", {
      action: "set_enabled",
      ...target,
      enabled: false,
    });
    expect(off).toMatchObject({ groups: [{ schedules: [{ id: "task-1", enabled: false }] }] });
    const on = yield* ok(fromPhone, "fwai_group_schedules", {
      action: "set_enabled",
      ...target,
      enabled: true,
    });
    expect(on).toMatchObject({ groups: [{ schedules: [{ id: "task-1", enabled: true }] }] });
    const confirmed = yield* ok(fromPhone, "fwai_group_schedules", {
      action: "confirm",
      ...target,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(confirmed).toMatchObject({
      groups: [{ schedules: [{ id: "task-1", confirmedBy: "user-owner" }] }],
    });
    const deleted = yield* ok(fromPhone, "fwai_group_schedules", { action: "delete", ...target });
    expect(deleted).toMatchObject({ groups: [{ schedules: [] }] });
    // Another owner's AI in a group this account runs: the group is named.
    yield* ok(fromPhone, "fwai_group_schedules", {
      action: "delete",
      conversationId: "group-5",
      botId: "bot-other",
      scheduleId: "task-9",
    });
    expect(asked.slice(1).map((operation) => operation.op)).toEqual([
      "schedule_enabled",
      "schedule_enabled",
      "schedule_confirm",
      "schedule_delete",
      "schedule_delete",
    ]);
    const noUpdatedAt = yield* call(fromPhone, "fwai_group_schedules", {
      action: "confirm",
      ...target,
    });
    expect(text(noUpdatedAt)).toContain("`updatedAt`");
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("reads many groups a chunk at a time, and asks the app even with none", () => {
  const asked: Array<FwaiClientGroupAiOperation> = [];
  return Effect.gen(function* () {
    reset();
    yield* servePhone(asked);
    world.bots = Array.from({ length: 51 }, (_, index) =>
      botFor({
        id: `bot-${index}`,
        conversationId: `group-${index}`,
        name: `AI ${index}`,
        threadId: botThread,
      }),
    );
    const listed = yield* ok(fromPhone, "fwai_group_schedules", { action: "list" });
    expect(
      asked.map((operation) => operation.op === "read" && operation.conversationIds.length),
    ).toEqual([50, 1]);
    expect((listed.groups as Array<unknown>).length).toBe(51);

    world.bots = [];
    asked.length = 0;
    const empty = yield* ok(fromPhone, "fwai_group_schedules", { action: "list" });
    expect(empty).toEqual({ action: "list", groups: [] });
    expect(asked).toEqual([{ op: "read", conversationIds: [] }]);
    const noApp = yield* call(fromSchedule, "fwai_group_schedules", { action: "list" });
    expect(text(noApp)).toContain("no_origin_client");
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("edits a group task's prompt or timing here, and the group confirms it again", () => {
  const asked: Array<FwaiClientGroupAiOperation> = [];
  return Effect.gen(function* () {
    reset();
    yield* servePhone(asked);
    const edited = yield* ok(fromSchedule, "fwai_group_schedules", {
      action: "edit",
      scheduleId: "task-1",
      prompt: "Summarize the week.",
      schedule: { type: "interval", everyMs: 3_600_000 },
    });
    expect(edited).toEqual({
      action: "edit",
      task: expect.objectContaining({
        scheduledTaskId: "task-1",
        prompt: "Summarize the week.",
        schedule: { type: "interval", everyMs: 3_600_000 },
      }),
      note: GROUP_TASK_EDIT_NOTE,
    });
    expect(world.edits).toEqual([
      {
        scheduledTaskId: "task-1",
        prompt: "Summarize the week.",
        schedule: { type: "interval", everyMs: 3_600_000 },
      },
    ]);
    const nothing = yield* call(fromSchedule, "fwai_group_schedules", {
      action: "edit",
      scheduleId: "task-1",
    });
    expect(text(nothing)).toContain("`prompt`, `title` or `schedule`");
    const notGroup = yield* call(fromSchedule, "fwai_group_schedules", {
      action: "edit",
      scheduleId: "task-other",
      prompt: "x",
    });
    expect(text(notGroup)).toContain("Only a group task of an AI on this environment");
    expect(world.edits).toHaveLength(1);
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("never reaches a client for a run no client started, a colleague or a group", () => {
  const asked: Array<FwaiClientGroupAiOperation> = [];
  return Effect.gen(function* () {
    reset();
    yield* servePhone(asked);
    const pause = yield* call(fromSchedule, "fwai_group_ai", { action: "pause", botId: "bot-1" });
    expect(text(pause)).toContain("no_origin_client");
    const tasks = yield* call(fromSchedule, "fwai_group_schedules", { action: "list" });
    expect(text(tasks)).toContain("no_origin_client");
    // Approving and the account's schedules are never a bot's; the rest wait for its owner.
    for (const [tool, args, fromBot] of [
      ["fwai_group_ai", { action: "list" }, "this run cannot ask for it"],
      ["fwai_group_ai", { action: "approve", deliveryId: "delivery-1" }, NEVER_FOR_BOTS],
      ["fwai_group_schedules", { action: "list" }, NEVER_FOR_BOTS],
      [
        "fwai_group_schedules",
        { action: "edit", scheduleId: "task-1", prompt: "x" },
        "this run cannot ask for it",
      ],
    ] as const) {
      const fromColleague = yield* call(colleague, tool, args);
      expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
      const fromGroup = yield* call(groupRun, tool, args);
      // A 普通 bot is refused what it does not hold; 开发 would wait for an owner nobody can ask.
      expect(text(fromGroup)).toMatch(
        fromBot === "this run cannot ask for it"
          ? /this run cannot ask for it|may not do that here|permission_denied/u
          : fromBot,
      );
    }
    expect(asked).toEqual([]);
    expect(world.dispatched).toEqual([]);
    expect(world.edits).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a thread below full access lists but changes nothing", () => {
  const asked: Array<FwaiClientGroupAiOperation> = [];
  return Effect.gen(function* () {
    reset();
    yield* servePhone(asked);
    const cautious = scopeOf({ originClientSessionId: phone.sessionId }, cautiousThread);
    const listed = yield* call(cautious, "fwai_group_ai", { action: "list" });
    expect(listed.isError, text(listed)).toBe(false);
    asked.length = 0;
    for (const [tool, args] of [
      ["fwai_group_ai", { action: "unbind", botId: "bot-1" }],
      ["fwai_group_ai", { action: "pause", botId: "bot-1" }],
      ["fwai_group_ai", { action: "approve", deliveryId: "delivery-1" }],
      ["fwai_group_schedules", { action: "delete", botId: "bot-1", scheduleId: "task-1" }],
      ["fwai_group_schedules", { action: "edit", scheduleId: "task-1", prompt: "x" }],
    ] as const) {
      const refused = yield* call(cautious, tool, args);
      expect(refused.isError, `${tool} ${args.action}`).toBe(true);
    }
    expect(asked).toEqual([]);
    expect(world.unbound).toEqual([]);
    expect(world.dispatched).toEqual([]);
    expect(world.edits).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});
