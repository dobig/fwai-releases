import { describe, expect, it } from "@effect/vitest";
import {
  chatBotPresetGrant,
  type ChatBotGrant,
  type ChatBotPreset,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  EnvironmentId,
  ProjectId,
  type ProviderInteractionMode,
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
import type * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import { heldDelivery } from "../../chatBot/ChatBotStore.testkit.ts";
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as GroupChatGate from "./groupChatGate.ts";

// `fwai_chat_add_bot` puts another of the owner's threads to work for the group: an environment
// write by run mode (the permissions design §7d), whatever the bot's preset.

const isToolResult = Schema.is(McpSchema.CallToolResult);
type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

const adding = (preset: ChatBotPreset): ChatBotGrant => {
  const grant = chatBotPresetGrant(preset);
  return { ...grant, chat: [...new Set([...grant.chat, "chat.bots.add" as const])] };
};

const cards = (asked: Array<ReadonlyArray<string>>) =>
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
  });

const world = (input: {
  readonly grant?: ChatBotGrant;
  readonly delivery?: ChatBotStore.StoredDelivery;
  readonly interactionMode?: ProviderInteractionMode;
}) => {
  const added: Array<unknown> = [];
  const delivery = input.delivery ?? heldDelivery("delivery-1", "thread-bot", false);
  const bot = botWithGrant("bot-1", input.grant ?? adding("standard"));
  const services: GroupChatGate.GroupChatGateServices = {
    projects: Option.none(),
    fileSystem: Option.none(),
    path: Option.none(),
    schedules: Option.none(),
    projections: Option.some({
      getThreadRecords: () =>
        Effect.succeed({
          thread: {
            runtimeMode: "full-access",
            interactionMode: input.interactionMode ?? "default",
            deletedAt: null,
          },
          runs: [],
        }),
      getThreadShell: () => Effect.succeed(null),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    content: Option.none(),
    deliveries: Option.some({
      get: () => Effect.succeed(delivery),
      bots: Effect.succeed([bot]),
    } as unknown as ChatBotStore.ChatBotStore["Service"]),
    grants: Option.some({
      effective: () =>
        Effect.succeed(ChatBotGrants.effectiveOf(bot, DEFAULT_CHAT_BOT_MACHINE_CEILING)),
    } as unknown as ChatBotGrants.ChatBotGrants["Service"]),
    scheduleHook: Option.none(),
    scheduledTasks: Option.none(),
  };
  const tool = {
    tool: new McpSchema.Tool({ name: "fwai_chat_add_bot", inputSchema: { type: "object" } }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.sync(() => {
        added.push(payload);
        return new McpSchema.CallToolResult({ isError: false, content: [] });
      }),
  } as unknown as AddToolOptions;
  const call = (
    options: {
      readonly subagent?: boolean;
      readonly runtimeMode?: RuntimeMode;
      readonly args?: Record<string, unknown>;
    } = {},
  ) =>
    GroupChatGate.groupChatTool(services)(tool)
      .handle(options.args ?? { threadId: "thread-reviewer", name: "Reviewer" })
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
  return { call, added };
};

const PRESETS: ReadonlyArray<ChatBotPreset> = ["standard", "developer", "owner"];
const BELOW_FULL_ACCESS: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
];

describe("a group AI adding another AI", () => {
  it.effect("waits for the owner's card in every mode, under every preset", () =>
    Effect.gen(function* () {
      for (const preset of PRESETS) {
        for (const runtimeMode of ["full-access", ...BELOW_FULL_ACCESS] as const) {
          const unanswered = world({ grant: adding(preset) });
          const answer = yield* unanswered.call({ runtimeMode });
          expect(answer.text, `${preset} ${runtimeMode}`).toContain("needs your owner's approval");
          expect(unanswered.added).toEqual([]);

          const asked: Array<ReadonlyArray<string>> = [];
          const approved = world({ grant: adding(preset) });
          const result = yield* approved
            .call({ runtimeMode })
            .pipe(Effect.provideService(FwaiConfirmCards.FwaiConfirmCards, cards(asked)));
          expect(result.isError, `${preset} ${runtimeMode}`).toBe(false);
          expect(asked).toEqual([["chat.bots.add"]]);
          expect(approved.added).toHaveLength(1);
        }
      }
    }),
  );

  it.effect("refuses in plan mode and in a run a scheduled task woke, even in full access", () =>
    Effect.gen(function* () {
      const planning = world({ interactionMode: "plan" });
      expect((yield* planning.call()).text).toContain("plan mode");
      expect(planning.added).toEqual([]);

      const own = heldDelivery("delivery-1", "thread-bot", false);
      const woken = world({
        delivery: {
          ...own,
          envelope: {
            ...own.envelope,
            trigger: { kind: "schedule", scheduleId: "task-1", scheduleName: "Daily" },
          },
        },
      });
      // Nobody is there to vouch for the AI it adds, whatever the mode.
      for (const runtimeMode of ["full-access", ...BELOW_FULL_ACCESS] as const) {
        expect((yield* woken.call({ runtimeMode })).text, runtimeMode).toContain("scheduled task");
      }
      expect(woken.added).toEqual([]);
    }),
  );

  it.effect("refuses without chat.bots.add, whatever the preset or mode", () =>
    Effect.gen(function* () {
      for (const preset of ["standard", "developer"] as const) {
        const { call, added } = world({ grant: chatBotPresetGrant(preset) });
        const answer = yield* call();
        expect(answer.text, preset).toContain("chat.bots.add");
        expect(added).toEqual([]);
      }
    }),
  );

  it.effect("refuses a delegated task, and an argument reaching past this environment", () =>
    Effect.gen(function* () {
      const { call, added } = world({});
      expect((yield* call({ subagent: true })).isError).toBe(true);
      const elsewhere = yield* call({
        args: { threadId: "thread-reviewer", name: "Reviewer", environmentId: "env-2" },
      });
      expect(elsewhere.text).toContain("not elsewhere");
      expect(added).toEqual([]);
    }),
  );
});
