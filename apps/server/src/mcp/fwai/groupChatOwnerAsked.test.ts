import { describe, expect, it } from "@effect/vitest";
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
import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import { heldDelivery } from "../../chatBot/ChatBotStore.testkit.ts";
import { rememberDeliveryTab } from "../../chatBot/chatBotDeliveryTabs.ts";
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import type * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { GroupOwnerApproved } from "./callerRun.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import * as GroupChatListing from "./groupChatListing.ts";
import { ownerStartedRequest } from "./groupChatOwnerAsked.ts";
import { ModeCleared } from "./modeCleared.ts";
import { callerView } from "./toolPermissions/handlers.ts";
import { lookupTool } from "./toolPermissions/lookup.ts";

// A group request its bot's owner started, through none but their own AIs, never waits for the
// owner to vouch for the bot: the calls that ask on anyone else's request run at once, as
// approved. What the owner's own full-access thread confirms still asks, nobody answers a card
// for a scheduled run, and what the gate refuses outright stays refused.

const isToolResult = Schema.is(McpSchema.CallToolResult);
type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

const OWNER = "olivia";
const threadId = ThreadId.make("thread-bot");

const requestBy = (
  userId: string,
  more: Partial<ChatBotStore.StoredDelivery["envelope"]> = {},
): ChatBotStore.StoredDelivery => {
  const row = heldDelivery("delivery-1", "thread-bot", false);
  const person = { userId, username: userId, external: false };
  return {
    ...row,
    envelope: {
      ...row.envelope,
      trigger: { kind: "user", ...person },
      rootUser: person,
      chainUserIds: [userId],
      ...more,
    },
  };
};

/** The owner asked Bob's AI, whose own instructions then woke the owner's. */
const throughBobsAi = requestBy(OWNER, {
  trigger: {
    kind: "agent",
    botId: "bot-bob",
    botName: "bob-bot",
    ownerUserId: "bob",
    ownerUsername: "bob",
  },
  chainUserIds: [OWNER, "bob"],
});

/** The owner's own group scheduled task: nobody is there to answer a card. */
const ownersSchedule = requestBy(OWNER, {
  trigger: { kind: "schedule", scheduleId: "schedule-1", scheduleName: "Nightly" },
});

const world = (
  row: ChatBotStore.StoredDelivery,
  /** An administrator's ceiling here (`limits.maxRuntimeMode`). */
  ceiling?: RuntimeMode,
) => {
  const asked: Array<string> = [];
  const ran: Array<{ readonly name: string; readonly approved: boolean }> = [];
  /** Whether the gate stood in for full access (`ModeCleared`) on each call that ran. */
  const cleared: Array<boolean> = [];
  // 开发 that may pass a saved secret on: it may ask for more, cannot list the vault, and asks
  // before it reaches past its thread.
  const developer = chatBotPresetGrant("developer");
  const grant: ChatBotGrant = { ...developer, fwai: [...developer.fwai, "fwai.secrets.use"] };
  const bot = { ...botWithGrant("bot-1", grant), ownerUserId: OWNER };
  const machineCeiling = DEFAULT_CHAT_BOT_MACHINE_CEILING;
  const services: GroupChatGate.GroupChatGateServices = {
    projects: Option.none(),
    fileSystem: Option.none(),
    path: Option.none(),
    schedules: Option.none(),
    projections: Option.none(),
    content: Option.none(),
    scheduleHook: Option.some({
      binding: () => Effect.succeed({ botId: "bot-1", creatorUserId: "alice" }),
    } as unknown as ChatBotScheduleHook.ChatBotScheduleHook["Service"]),
    scheduledTasks: Option.some({
      runNow: () =>
        Effect.sync(() => {
          ran.push({ name: "run_scheduled_task_now", approved: true });
          return {
            task: {
              id: "task-1",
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
    deliveries: Option.some({
      get: () => Effect.succeed(row),
      bots: Effect.succeed([bot]),
    } as unknown as ChatBotStore.ChatBotStore["Service"]),
    grants: Option.some({
      ceiling: Effect.succeed({ ceiling: machineCeiling, isDefault: false }),
      onceAllowed: () => Effect.succeed(new Set()),
      effective: () => Effect.succeed(ChatBotGrants.effectiveOf(bot, machineCeiling)),
    } as unknown as ChatBotGrants.ChatBotGrants["Service"]),
  };
  const cards = FwaiConfirmCards.FwaiConfirmCards.of({
    confirm: (input) =>
      Effect.sync(() => {
        asked.push(input.tool);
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
  const scope = (
    runtimeMode: RuntimeMode = "full-access",
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "session-1",
    thread: {
      threadId,
      providerSessionId: "session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
    issuedAt: 1,
    ...(ceiling === undefined ? {} : { runtimeModeCeiling: ceiling }),
    fwaiRun: {
      originBotDeliveryId: "delivery-1",
      botDeliveryId: "delivery-1",
      groupChat: {
        threadId,
        projectId: ProjectId.make("project-bot"),
        worktreePath: null,
        runtimeMode,
      },
      modes: { runtimeMode, interactionMode: "default" },
    },
  });
  const call = (
    name: string,
    args: Record<string, unknown>,
    runtimeMode: RuntimeMode = "full-access",
  ) => {
    const tool = {
      tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
      annotations: Context.empty(),
      handle: () =>
        Effect.gen(function* () {
          ran.push({ name, approved: yield* GroupOwnerApproved });
          const mark = yield* Effect.serviceOption(ModeCleared);
          cleared.push(Option.isSome(mark) && mark.value.confirmed);
          return new McpSchema.CallToolResult({ isError: false, content: [] });
        }),
    } as unknown as AddToolOptions;
    return GroupChatGate.groupChatTool(services)(tool)
      .handle(args)
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope(runtimeMode)),
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: new McpSchema.ClientCapabilities({}),
          }),
        ),
        Effect.provideService(FwaiConfirmCards.FwaiConfirmCards, cards),
        Effect.filterOrElse(isToolResult, () => Effect.die("expected a tool result")),
        Effect.orDie,
        Effect.map((answer) => ({
          isError: answer.isError === true,
          text: answer.content.map((part) => ("text" in part ? part.text : "")).join(""),
        })),
      );
  };
  /** What `fwai_tool_permissions` reports for the call, from the services the gate reads. */
  const lookedUp = (
    name: string,
    args: Record<string, unknown>,
    runtimeMode: RuntimeMode = "full-access",
  ) =>
    callerView(scope(runtimeMode)).pipe(
      Effect.provideService(ChatBotStore.ChatBotStore, Option.getOrThrow(services.deliveries)),
      Effect.provideService(ChatBotGrants.ChatBotGrants, Option.getOrThrow(services.grants)),
      Effect.map((view) => lookupTool(view, { name, arguments: args }).calls?.[0]?.status),
    );
  const listed = (name: string) => GroupChatListing.missingForRun(scope(), name, services);
  return { call, asked, ran, cleared, lookedUp, listed };
};

/** Calls that wait for the owner's card when anyone else asks: past this thread, a secret typed. */
const ASKING: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["list_thread_issues", { threadId: "thread-owner-private" }],
  ["preview_act", { tabId: "tab-own", action: "type", secretRef: "ref-1" }],
];

describe("a group request its bot's owner started", () => {
  it("is told apart by everyone in the chain, not only who started it", () => {
    const bots = [{ id: "bot-1", ownerUserId: OWNER }];
    expect(ownerStartedRequest(requestBy(OWNER), bots)).toBe(true);
    expect(ownerStartedRequest(ownersSchedule, bots)).toBe(true);
    expect(ownerStartedRequest(requestBy("alice"), bots)).toBe(false);
    expect(ownerStartedRequest(requestBy(OWNER), [{ id: "bot-2", ownerUserId: OWNER }])).toBe(
      false,
    );
    // Someone else's AI passed it on, at the last hop or an earlier one.
    expect(ownerStartedRequest(throughBobsAi, bots)).toBe(false);
    const ownersAi = {
      kind: "agent",
      botId: "bot-0",
      botName: "olivia-helper",
      ownerUserId: OWNER,
      ownerUsername: OWNER,
    } as const;
    expect(ownerStartedRequest(requestBy(OWNER, { trigger: ownersAi }), bots)).toBe(true);
    expect(
      ownerStartedRequest(
        requestBy(OWNER, { trigger: ownersAi, chainUserIds: [OWNER, "bob"] }),
        bots,
      ),
    ).toBe(false);
    // A relay that does not say who the chain passed through: only an AI's hop is in doubt.
    const { chainUserIds: _dropped, ...older } = requestBy(OWNER, { trigger: ownersAi }).envelope;
    const olderRow = { ...requestBy(OWNER), envelope: older };
    expect(ownerStartedRequest(olderRow, bots)).toBe(false);
    const { chainUserIds: _also, ...olderDirect } = requestBy(OWNER).envelope;
    expect(ownerStartedRequest({ ...requestBy(OWNER), envelope: olderDirect }, bots)).toBe(true);
  });

  it.effect("runs what would ask the owner at once, as approved", () =>
    Effect.gen(function* () {
      rememberDeliveryTab("delivery-1", "tab-own", threadId);
      const { call, asked, ran } = world(requestBy(OWNER));
      // The vault the bot does not hold is no permission request either: the owner asked.
      for (const [name, args] of [["secret_list", {}], ...ASKING] as const) {
        const answer = yield* call(name, args);
        expect(answer.isError, `${name}: ${answer.text}`).toBe(false);
      }
      expect(asked).toEqual([]);
      expect(ran).toEqual(
        ["secret_list", ...ASKING.map(([name]) => name)].map((name) => ({ name, approved: true })),
      );
    }),
  );

  it.effect("asks the owner for the same calls when someone else started it", () =>
    Effect.gen(function* () {
      rememberDeliveryTab("delivery-1", "tab-own", threadId);
      const { call, asked, ran } = world(requestBy("alice"));
      const vault = yield* call("secret_list", {});
      expect(vault.text).toContain('"code":"permission_denied"');
      for (const [name, args] of ASKING) yield* call(name, args);
      expect(asked).toEqual(ASKING.map(([name]) => name));
      expect(ran.map((entry) => entry.name)).toEqual(ASKING.map(([name]) => name));
    }),
  );

  it.effect("still cannot ask for a new secret, nor upload from outside its checkout", () =>
    Effect.gen(function* () {
      const { call, asked, ran } = world(requestBy(OWNER));
      const secret = yield* call("request_secret", { label: "GitHub token" });
      expect(secret.isError).toBe(true);
      expect(secret.text).toContain("named exactly with `name`");
      const upload = yield* call("preview_act", {
        tabId: "tab-own",
        action: "upload",
        paths: ["/etc/passwd"],
      });
      expect(upload.isError).toBe(true);
      expect(asked).toEqual([]);
      expect(ran).toEqual([]);
    }),
  );

  it.effect("is someone else's request when another member's AI passed it on", () =>
    Effect.gen(function* () {
      rememberDeliveryTab("delivery-1", "tab-own", threadId);
      const { call, asked, ran } = world(throughBobsAi);
      const vault = yield* call("secret_list", {});
      expect(vault.text).toContain('"code":"permission_denied"');
      for (const [name, args] of ASKING) yield* call(name, args);
      expect(asked).toEqual(ASKING.map(([name]) => name));
      expect(ran.map((entry) => entry.name)).toEqual(ASKING.map(([name]) => name));
    }),
  );

  it.effect("still asks what the owner's own full-access thread confirms", () =>
    Effect.gen(function* () {
      const { call, asked, ran } = world(requestBy(OWNER));
      const published = yield* call("fwai_project_publish", {});
      expect(published.isError, published.text).toBe(false);
      expect(asked).toEqual(["fwai_project_publish"]);
      expect(ran).toEqual([{ name: "fwai_project_publish", approved: true }]);
    }),
  );

  it.effect("asks nobody for its scheduled run: what would confirm is refused", () =>
    Effect.gen(function* () {
      rememberDeliveryTab("delivery-1", "tab-own", threadId);
      const { call, asked, ran } = world(ownersSchedule);
      for (const [name, args] of [
        ["fwai_project_publish", {}],
        ["preview_act", { tabId: "tab-own", action: "type", secretRef: "ref-1" }],
        ["fwai_chat_add_bot", { threadId: "thread-owner-private" }],
      ] as const) {
        const answer = yield* call(name, args);
        expect(answer.isError, `${name}: ${answer.text}`).toBe(true);
      }
      expect(asked).toEqual([]);
      // What full access runs unasked still runs: the owner set the task up.
      const vault = yield* call("secret_list", {});
      expect(vault.isError, vault.text).toBe(false);
      expect(ran).toEqual([{ name: "secret_list", approved: true }]);
    }),
  );

  it.effect("lists, searches and looks up its tools as the gate runs them", () =>
    Effect.gen(function* () {
      const own = world(requestBy(OWNER));
      expect(yield* own.listed("secret_list")).toBe(undefined);
      expect(yield* own.lookedUp("secret_list", {})).toBe("runs");
      expect(yield* own.lookedUp("list_thread_issues", { threadId: "thread-owner-private" })).toBe(
        "runs",
      );
      expect(yield* own.lookedUp("fwai_project_publish", {})).toBe("confirm");

      const others = world(requestBy("alice"));
      expect(yield* others.listed("secret_list")).toMatchObject({
        missing: ["fwai.secrets.list"],
      });
      expect(yield* others.lookedUp("secret_list", {})).toBe("missing");
      expect(
        yield* others.lookedUp("list_thread_issues", { threadId: "thread-owner-private" }),
      ).toBe("confirm");
    }),
  );

  it.effect("stays under an administrator's ceiling, as the owner's own thread does", () =>
    Effect.gen(function* () {
      rememberDeliveryTab("delivery-1", "tab-own", threadId);
      const typing = { tabId: "tab-own", action: "type", text: "hello" };
      // The side chat runs clamped to the ceiling, so the owner's call is judged there too.
      const capped = world(requestBy(OWNER), "approval-required");
      const typed = yield* capped.call("preview_act", typing, "approval-required");
      expect(typed.isError, typed.text).toBe(false);
      expect(capped.asked).toEqual(["preview_act"]);
      expect(yield* capped.lookedUp("preview_act", typing, "approval-required")).toBe("confirm");
      expect(capped.cleared).toEqual([true]);

      // What the ceiling runs unasked is no stand-in for full access a declaration demands.
      const auto = world(requestBy(OWNER), "auto");
      const autoTyped = yield* auto.call("preview_act", typing, "auto");
      expect(autoTyped.isError, autoTyped.text).toBe(false);
      expect(auto.asked).toEqual([]);
      expect(auto.cleared).toEqual([false]);

      const scheduled = world(ownersSchedule, "approval-required");
      const unattended = yield* scheduled.call("preview_act", typing, "approval-required");
      expect(unattended.isError).toBe(true);
      expect(scheduled.asked).toEqual([]);
      expect(scheduled.ran).toEqual([]);

      // Without a ceiling the same call runs at once.
      const open = world(requestBy(OWNER));
      const ran = yield* open.call("preview_act", typing, "approval-required");
      expect(ran.isError, ran.text).toBe(false);
      expect(open.asked).toEqual([]);
      expect(open.cleared).toEqual([true]);
    }),
  );

  it.effect("runs its group's task now unasked from a side chat below full access", () =>
    Effect.gen(function* () {
      const own = world(requestBy(OWNER));
      const ran = yield* own.call("run_scheduled_task_now", { taskId: "task-1" }, "auto");
      expect(ran.isError, ran.text).toBe(false);
      expect(own.asked).toEqual([]);
      expect(own.ran.map((entry) => entry.name)).toEqual(["run_scheduled_task_now"]);
      expect(yield* own.lookedUp("run_scheduled_task_now", { taskId: "task-1" }, "auto")).toBe(
        "runs",
      );

      // Anyone else's request still asks the owner below full access.
      const others = world(requestBy("alice"));
      yield* others.call("run_scheduled_task_now", { taskId: "task-1" }, "auto");
      expect(others.asked).toEqual(["run_scheduled_task_now"]);
    }),
  );

  it("never counts a chain naming nobody as the owner's", () => {
    const bots = [{ id: "bot-1", ownerUserId: OWNER }];
    expect(ownerStartedRequest(requestBy(OWNER, { chainUserIds: [] }), bots)).toBe(false);
  });
});
