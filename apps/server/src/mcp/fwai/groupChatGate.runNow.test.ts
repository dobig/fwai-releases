import { expect, it } from "@effect/vitest";
import {
  chatBotPresetGrant,
  type ChatBotGrant,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, type McpServer } from "effect/ai";

import * as ChatBotGrants from "../../chatBot/ChatBotGrants.ts";
import { botWithGrant } from "../../chatBot/ChatBotGrants.testkit.ts";
import type * as ChatBotScheduleHook from "../../chatBot/ChatBotScheduleHook.ts";
import type * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import { heldDelivery } from "../../chatBot/ChatBotStore.testkit.ts";
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import type * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as GroupChatGate from "./groupChatGate.ts";

// `run_scheduled_task_now` in a group run: only this bot's group tasks, made by whoever asked (or
// any for the bot's owner), from the request's own run that no schedule woke.

const isToolResult = Schema.is(McpSchema.CallToolResult);
type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

const managing = (): ChatBotGrant => {
  const grant = chatBotPresetGrant("standard");
  return { ...grant, chat: [...new Set([...grant.chat, "chat.schedules.manage" as const])] };
};

const BINDINGS: Record<string, { readonly creatorUserId: string }> = {
  "task-alice": { creatorUserId: "alice" },
  "task-bob": { creatorUserId: "bob" },
};

const world = (input: {
  readonly grant?: ChatBotGrant;
  readonly delivery?: ChatBotStore.StoredDelivery;
}) => {
  const ran: Array<string> = [];
  const upstream: Array<string> = [];
  const delivery = input.delivery ?? heldDelivery("delivery-1", "thread-bot", false);
  const bot = { ...botWithGrant("bot-1", input.grant ?? managing()), ownerUserId: "olivia" };
  const services: GroupChatGate.GroupChatGateServices = {
    projects: Option.none(),
    fileSystem: Option.none(),
    path: Option.none(),
    schedules: Option.none(),
    projections: Option.none(),
    content: Option.none(),
    deliveries: Option.some({
      get: () => Effect.succeed(delivery),
      bots: Effect.succeed([bot]),
    } as unknown as ChatBotStore.ChatBotStore["Service"]),
    grants: Option.some({
      ceiling: Effect.succeed({ ceiling: DEFAULT_CHAT_BOT_MACHINE_CEILING, isDefault: true }),
      effective: () =>
        Effect.succeed(ChatBotGrants.effectiveOf(bot, DEFAULT_CHAT_BOT_MACHINE_CEILING)),
    } as unknown as ChatBotGrants.ChatBotGrants["Service"]),
    scheduleHook: Option.some({
      binding: (taskId: string) =>
        Effect.succeed(
          BINDINGS[taskId] === undefined
            ? undefined
            : { taskId, botId: "bot-1", originDeliveryId: null, ...BINDINGS[taskId] },
        ),
    } as unknown as ChatBotScheduleHook.ChatBotScheduleHook["Service"]),
    scheduledTasks: Option.some({
      runNow: ({ id }: { readonly id: string }) =>
        Effect.sync(() => {
          ran.push(id);
          return {
            task: {
              id,
              lastRunQueued: false,
              lastRunStatus: "succeeded",
              lastRunError: null,
              runCount: 1,
              nextRunAt: null,
            },
            threadId: null,
          };
        }),
    } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]),
  };
  const tool = {
    tool: new McpSchema.Tool({ name: "run_scheduled_task_now", inputSchema: { type: "object" } }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.sync(() => {
        upstream.push(JSON.stringify(payload));
        return new McpSchema.CallToolResult({ isError: false, content: [] });
      }),
  } as unknown as AddToolOptions;
  const call = (
    taskId: string,
    options: { readonly subagent?: boolean; readonly runtimeMode?: RuntimeMode } = {},
  ) =>
    GroupChatGate.groupChatTool(services)(tool)
      .handle({ taskId })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment-1"),
          requestNamespace: "session-1",
          thread: {
            threadId: ThreadId.make("thread-bot"),
            providerSessionId: "session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
            ...(options.subagent === true ? { subagent: true } : {}),
          },
          client: undefined,
          capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
          issuedAt: 1,
          fwaiRun: {
            originBotDeliveryId: "delivery-1",
            ...(options.subagent === true ? {} : { botDeliveryId: "delivery-1" }),
            groupChat: {
              threadId: ThreadId.make("thread-bot"),
              projectId: ProjectId.make("project-bot"),
              worktreePath: null,
              runtimeMode: options.runtimeMode ?? "full-access",
            },
          },
        }),
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: new McpSchema.ClientCapabilities({}),
          }),
        ),
        Effect.filterOrElse(isToolResult, () => Effect.die("expected a tool result")),
        Effect.orDie,
        Effect.map((answer) => ({
          isError: answer.isError === true,
          text: answer.content.map((part) => ("text" in part ? part.text : "")).join(""),
        })),
      );
  return { call, ran, upstream };
};

it.effect("runs the asker's own group task, never through upstream's full-access check", () =>
  Effect.gen(function* () {
    const { call, ran, upstream } = world({});
    expect((yield* call("task-alice")).isError).toBe(false);
    expect(ran).toEqual(["task-alice"]);
    expect(upstream).toEqual([]);
  }),
);

it.effect("refuses another member's task, and the owner's private ones", () =>
  Effect.gen(function* () {
    const { call, ran } = world({});
    for (const taskId of ["task-bob", "task-owner-private"]) {
      const answer = yield* call(taskId);
      expect(answer.isError, taskId).toBe(true);
      expect(answer.text, taskId).toContain("own group scheduled tasks");
    }
    expect(ran).toEqual([]);
  }),
);

it.effect("runs any of the bot's group tasks when its owner asked", () =>
  Effect.gen(function* () {
    const own = heldDelivery("delivery-1", "thread-bot", false);
    const { call, ran } = world({
      delivery: {
        ...own,
        envelope: {
          ...own.envelope,
          rootUser: { userId: "olivia", username: "olivia", external: false },
        },
      },
    });
    expect((yield* call("task-bob")).isError).toBe(false);
    expect(ran).toEqual(["task-bob"]);
  }),
);

it.effect("refuses a delegated task, a run a schedule woke, and a bot that cannot manage", () =>
  Effect.gen(function* () {
    const child = world({});
    const fromChild = yield* child.call("task-alice", { subagent: true });
    expect(fromChild.isError).toBe(true);
    expect(child.ran).toEqual([]);

    const own = heldDelivery("delivery-1", "thread-bot", false);
    const woken = world({
      delivery: {
        ...own,
        envelope: {
          ...own.envelope,
          trigger: { kind: "schedule", scheduleId: "task-alice", scheduleName: "Daily" },
        },
      },
    });
    expect((yield* woken.call("task-alice")).text).toContain("scheduled task woke");
    expect(woken.ran).toEqual([]);

    const plain = chatBotPresetGrant("standard");
    const standard = world({
      grant: { ...plain, chat: plain.chat.filter((id) => id !== "chat.schedules.manage") },
    });
    const refused = yield* standard.call("task-alice");
    expect(refused.text).toContain("chat.schedules.manage");
    expect(standard.ran).toEqual([]);
  }),
);

it.effect("below full access it waits for the owner, who cannot be asked here", () =>
  Effect.gen(function* () {
    const { call, ran } = world({});
    const answer = yield* call("task-alice", { runtimeMode: "auto" });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("needs your owner's approval");
    expect(ran).toEqual([]);
  }),
);

it.effect("the owner's card for it names the group permission it uses", () =>
  Effect.gen(function* () {
    const { call, ran } = world({});
    const asked: Array<ReadonlyArray<string>> = [];
    const answer = yield* call("task-alice", { runtimeMode: "auto" }).pipe(
      Effect.provideService(
        FwaiConfirmCards.FwaiConfirmCards,
        FwaiConfirmCards.FwaiConfirmCards.of({
          confirm: (input) =>
            Effect.sync(() => {
              asked.push(input.permissions);
              return "approved" as const;
            }),
          openStanding: () => Effect.die("unused"),
          release: () => Effect.void,
          answer: () => Effect.void,
          subscribe: () => Stream.empty,
          withdraw: () => Effect.void,
          withdrawByDelivery: () => Effect.void,
          withdrawByThread: () => Effect.void,
          pending: Effect.succeed([]),
          endOf: () => Effect.succeed(null),
          changes: Stream.empty,
          waits: Stream.empty,
        }),
      ),
    );
    expect(answer.isError).toBe(false);
    expect(asked).toEqual([["chat.schedules.manage"]]);
    expect(ran).toEqual(["task-alice"]);
  }),
);
