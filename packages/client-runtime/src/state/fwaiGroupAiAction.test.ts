import { describe, expect, it } from "@effect/vitest";
import {
  type ChatBot,
  DEFAULT_CHAT_BOT_POLICY,
  RelayChatBotRefusedError,
  type RelayChatBotsResponse,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ConnectionBlockedError, ConnectionTransientError } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RelayChatConversations from "../relay/chatConversations.ts";
import { ClientOperationOffline } from "../relay/fwaiSync/clientOperationErrors.ts";
import { fwaiGroupAiFailureText, fwaiGroupAiOutcome } from "./fwaiGroupAiAction.ts";

const schedule = {
  id: "task-1",
  botId: "bot-1",
  creatorUserId: "user-alice",
  name: "Digest",
  schedule: "daily 09:00",
  enabled: true,
  nextAt: null,
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const bot = {
  id: "bot-1",
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "user-owner",
  ownerUsername: "owner",
  environmentId: "environment-1",
  threadId: "thread-1",
  status: "active",
  pausedReason: null,
  // Changed in the group since this environment last synced.
  policy: { ...DEFAULT_CHAT_BOT_POLICY, allowSchedules: false },
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: "2026-12-01T00:00:00.000Z",
} as unknown as ChatBot;

const refused = () =>
  new ManagedRelay.ManagedRelayRequestFailedError({
    action: "call relay chat",
    cause: new RelayChatBotRefusedError({ code: "not_allowed", traceId: "trace-1" }),
    status: 403,
  });

/** The chat service as the client's screens call it, recording each call. */
const chatWith = (
  fail: Readonly<Record<string, ManagedRelay.ManagedRelayRequestFailedError>> = {},
) => {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const response: RelayChatBotsResponse = { bots: [bot], deliveries: [], schedules: [schedule] };
  const record =
    (name: string) =>
    (...args: ReadonlyArray<unknown>) =>
      name in fail
        ? Effect.fail(fail[name]!)
        : Effect.sync(() => {
            calls.push([name, ...args]);
            return response;
          });
  const service = {
    readBots: (conversationId: string) =>
      conversationId in fail
        ? Effect.fail(fail[conversationId]!)
        : Effect.sync(() => {
            calls.push(["readBots", conversationId]);
            return response;
          }),
    updateBot: record("updateBot"),
    cancelBotDelivery: record("cancelBotDelivery"),
    retryBotDelivery: record("retryBotDelivery"),
    stopBotChain: record("stopBotChain"),
    setBotScheduleEnabled: record("setBotScheduleEnabled"),
    confirmBotSchedule: record("confirmBotSchedule"),
    deleteBotSchedule: record("deleteBotSchedule"),
  };
  const layer = Layer.succeed(
    RelayChatConversations.RelayChatConversations,
    service as unknown as RelayChatConversations.RelayChatConversations["Service"],
  );
  return { calls, layer };
};

const groupOf = (outcome: Effect.Success<ReturnType<typeof fwaiGroupAiOutcome>>) =>
  outcome.type === "ok" && outcome.result.action === "group_ai" ? outcome.result.groups : [];

describe("group_ai client action", () => {
  it.effect("answers each change with the relay's own reply, reading nothing more", () => {
    const { calls, layer } = chatWith();
    return Effect.gen(function* () {
      const paused = yield* fwaiGroupAiOutcome({
        op: "update_bot",
        conversationId: "group-1",
        botId: "bot-1",
        change: { paused: true },
      });
      expect(groupOf(paused)).toEqual([
        {
          conversationId: "group-1",
          bots: [bot],
          deliveries: [],
          failedDeliveries: [],
          schedules: [schedule],
        },
      ]);
      yield* fwaiGroupAiOutcome({ op: "stop_chain", conversationId: "group-1", chainId: "c-1" });
      yield* fwaiGroupAiOutcome({
        op: "retry_delivery",
        conversationId: "group-1",
        deliveryId: "d-1",
      });
      yield* fwaiGroupAiOutcome({
        op: "schedule_enabled",
        conversationId: "group-1",
        botId: "bot-1",
        scheduleId: "task-1",
        enabled: false,
      });
      yield* fwaiGroupAiOutcome({
        op: "schedule_confirm",
        conversationId: "group-1",
        botId: "bot-1",
        scheduleId: "task-1",
        updatedAt: schedule.updatedAt,
      });
      yield* fwaiGroupAiOutcome({
        op: "schedule_delete",
        conversationId: "group-1",
        botId: "bot-1",
        scheduleId: "task-1",
      });
      expect(calls).toEqual([
        ["updateBot", "group-1", "bot-1", { paused: true }],
        ["stopBotChain", "group-1", "c-1"],
        ["retryBotDelivery", "group-1", "d-1"],
        ["setBotScheduleEnabled", "group-1", "bot-1", "task-1", false],
        ["confirmBotSchedule", "group-1", "bot-1", "task-1", schedule.updatedAt],
        ["deleteBotSchedule", "group-1", "bot-1", "task-1"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("merges a policy change onto the AI as the relay has it now", () => {
    const { calls, layer } = chatWith();
    return Effect.gen(function* () {
      yield* fwaiGroupAiOutcome({
        op: "update_bot",
        conversationId: "group-1",
        botId: "bot-1",
        change: { name: "Helper 2", policy: { mentionPolicy: "org_members_only" } },
      });
      expect(calls).toEqual([
        ["readBots", "group-1"],
        [
          "updateBot",
          "group-1",
          "bot-1",
          {
            name: "Helper 2",
            policy: { ...bot.policy, mentionPolicy: "org_members_only" },
          },
        ],
      ]);
      const missing = yield* fwaiGroupAiOutcome({
        op: "update_bot",
        conversationId: "group-1",
        botId: "bot-9",
        change: { policy: { fullAccess: true } },
      });
      expect(missing).toEqual({ type: "error", message: "The group has no such AI: bot-9." });
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads each group apart, so one it cannot read does not hide the rest", () => {
    const { layer } = chatWith({ "group-gone": refused() });
    return Effect.gen(function* () {
      const read = yield* fwaiGroupAiOutcome({
        op: "read",
        conversationIds: ["group-1", "group-gone"],
      });
      expect(groupOf(read)).toMatchObject([
        { conversationId: "group-1", schedules: [schedule] },
        {
          conversationId: "group-gone",
          bots: [],
          schedules: [],
          error: "The relay refused it with this account (not_allowed).",
        },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("tells the agent the relay's refusal", () => {
    const { calls, layer } = chatWith({ cancelBotDelivery: refused() });
    return Effect.gen(function* () {
      const answer = yield* fwaiGroupAiOutcome({
        op: "cancel_delivery",
        conversationId: "group-1",
        deliveryId: "delivery-1",
      });
      expect(answer).toEqual({
        type: "error",
        message: "The relay refused it with this account (not_allowed).",
      });
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it("names the real cause of each failure", () => {
    expect(
      fwaiGroupAiFailureText(
        new ManagedRelay.ManagedRelayRequestTimeoutError({
          activity: "Relay chat call",
          timeoutMs: 1,
          traceId: null,
        }),
      ),
    ).toBe("The relay could not be reached from the app (offline).");
    expect(
      fwaiGroupAiFailureText(
        new ManagedRelay.ManagedRelayRequestFailedError({
          action: "call relay chat",
          cause: null,
          transportFailed: true,
        }),
      ),
    ).toBe("The relay could not be reached from the app (offline).");
    // Not sent on the message channel: no network.
    expect(fwaiGroupAiFailureText(new ClientOperationOffline())).toBe(
      "The relay could not be reached from the app (offline).",
    );
    expect(fwaiGroupAiFailureText(new RelayChatConversations.ChatStaleError())).toContain(
      "signed-in account changed",
    );
    expect(
      fwaiGroupAiFailureText(
        new ConnectionBlockedError({ reason: "authentication", detail: "no token", hop: "device" }),
      ),
    ).toContain("not signed in");
    expect(
      fwaiGroupAiFailureText(new ConnectionTransientError({ reason: "network", detail: "down" })),
    ).toBe("The app could not get its account's relay token (network).");
  });
});
