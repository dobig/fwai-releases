import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ThreadId } from "../baseSchemas.ts";
import { CHAT_GROUP_MEMBERS_MAX } from "./chat.ts";
import {
  CHAT_BOT_CONTEXT_MAX_BYTES,
  CHAT_BOT_CONTEXT_MESSAGES_MAX,
  CHAT_BOT_INSTRUCTIONS_MAX_LENGTH,
  CHAT_GROUP_BOTS_MAX,
  type ChatBotEnvelope,
} from "./chatBots.ts";
import {
  CHAT_BOT_MESSAGE_TYPES,
  CHAT_BOT_MESSAGES_FROM_ENVIRONMENT,
  CHAT_BOT_MESSAGES_TO_ENVIRONMENT,
  CHAT_BOT_REPORT_KEY,
  CHAT_BOT_REPORT_LIST_MAX,
  ChatBotBotMessage,
  ChatBotBotStatusMessage,
  ChatBotCloseMessage,
  ChatBotDeliveryEndedMessage,
  ChatBotDeliveryMessage,
  ChatBotDeliveryPostedMessage,
  ChatBotDeliveryStateMessage,
  ChatBotProgressMessage,
  ChatBotReplyMessage,
  ChatBotReportMessage,
  ChatBotScheduleFireMessage,
  ChatBotScheduleFireResultMessage,
  ChatBotScheduleMirrorMessage,
  ChatBotScheduleStateMessage,
  chatBotProgressPostedKey,
  chatBotReplyPostedKey,
  chatBotScheduleKey,
} from "./chatBotMessages.ts";
import {
  RELAY_MESSAGES_MAX_BODY_BYTES,
  type RelayMessageTypeDefinition,
  relayMessageJsonBytes,
} from "./relayMessages.ts";

const decoders = {
  delivery: Schema.decodeUnknownExit(ChatBotDeliveryMessage.body),
  posted: Schema.decodeUnknownExit(ChatBotDeliveryPostedMessage.body),
  progress: Schema.decodeUnknownExit(ChatBotProgressMessage.body),
  reply: Schema.decodeUnknownExit(ChatBotReplyMessage.body),
  report: Schema.decodeUnknownExit(ChatBotReportMessage.body),
  fireResult: Schema.decodeUnknownExit(ChatBotScheduleFireResultMessage.body),
  mirror: Schema.decodeUnknownExit(ChatBotScheduleMirrorMessage.body),
};
const accepts = (decode: (body: unknown) => Exit.Exit<unknown, unknown>, body: unknown) =>
  Exit.isSuccess(decode(body));
const decoded = <A>(decode: (body: unknown) => Exit.Exit<A, unknown>, body: unknown): A => {
  const exit = decode(body);
  if (Exit.isFailure(exit)) throw new Error(String(exit.cause));
  return exit.value;
};

const DAY = 86_400;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("chat bot message types", () => {
  it("registers each type once, by direction, as the design table has it", () => {
    const row = (definition: RelayMessageTypeDefinition) => [
      definition.type,
      definition.latest,
      definition.maxTtlSeconds,
      definition.feature,
    ];
    const event = (type: string) => [type, false, DAY, "chatBotMessages"];
    const latest = (type: string) => [type, true, undefined, "chatBotMessages"];
    expect(CHAT_BOT_MESSAGES_TO_ENVIRONMENT.map(row)).toEqual([
      event("chatBot.delivery"),
      latest("chatBot.deliveryEnded"),
      latest("chatBot.deliveryPosted"),
      latest("chatBot.bot"),
      latest("chatBot.scheduleState"),
      event("chatBot.scheduleFireResult"),
    ]);
    expect(CHAT_BOT_MESSAGES_FROM_ENVIRONMENT.map(row)).toEqual([
      latest("chatBot.deliveryState"),
      event("chatBot.progress"),
      event("chatBot.reply"),
      event("chatBot.close"),
      latest("chatBot.botStatus"),
      latest("chatBot.scheduleMirror"),
      event("chatBot.scheduleFire"),
      latest("chatBot.report"),
    ]);
    const named = [
      ChatBotDeliveryMessage,
      ChatBotDeliveryEndedMessage,
      ChatBotDeliveryPostedMessage,
      ChatBotBotMessage,
      ChatBotScheduleStateMessage,
      ChatBotScheduleFireResultMessage,
      ChatBotDeliveryStateMessage,
      ChatBotProgressMessage,
      ChatBotReplyMessage,
      ChatBotCloseMessage,
      ChatBotBotStatusMessage,
      ChatBotScheduleMirrorMessage,
      ChatBotScheduleFireMessage,
      ChatBotReportMessage,
    ];
    expect(new Set<unknown>(CHAT_BOT_MESSAGE_TYPES)).toEqual(new Set<unknown>(named));
    expect(new Set(named.map((definition) => definition.type)).size).toBe(14);
  });

  it("keys messages as both sides build them", () => {
    expect(chatBotScheduleKey({ botId: "b1", scheduleId: "s1" })).toBe("b1/s1");
    expect(chatBotReplyPostedKey("d1")).toBe("d1/reply");
    expect(chatBotProgressPostedKey("d1", "r1")).toBe("d1/progress/r1");
    expect(CHAT_BOT_REPORT_KEY).toBe("report");
  });

  it("names a progress's round and never a reply's", () => {
    const posted = { deliveryId: "d1", seq: 7 };
    expect(accepts(decoders.posted, { ...posted, kind: "reply" })).toBe(true);
    expect(accepts(decoders.posted, { ...posted, kind: "progress", round: "r1" })).toBe(true);
    expect(accepts(decoders.posted, { ...posted, kind: "progress" })).toBe(false);
    expect(accepts(decoders.posted, { ...posted, kind: "reply", round: "r1" })).toBe(false);
    expect(accepts(decoders.posted, { ...posted, kind: "progress", round: 1 })).toBe(false);
  });

  it("lets progress wake nobody, and a reply name the AIs it wakes", () => {
    const progress = { deliveryId: "d1", round: "r1", body: "  half way\n" };
    expect(decoded(decoders.progress, { ...progress, mentionBotIds: ["b2"] })).toEqual(progress);
    expect(accepts(decoders.progress, { ...progress, round: 3 })).toBe(false);
    expect(accepts(decoders.progress, { ...progress, body: "  " })).toBe(false);
    expect(decoded(decoders.reply, { deliveryId: "d1", body: "done" })).toEqual({
      deliveryId: "d1",
      body: "done",
    });
    expect(
      decoded(decoders.reply, { deliveryId: "d1", body: "done", mentionBotIds: ["b2"] }),
    ).toMatchObject({ mentionBotIds: ["b2"] });
  });

  it("answers a fire without what the run is told, and names a fired run's delivery", () => {
    const result = { botId: "b1", scheduleId: "s1", fireKey: "2026-12-27T09:00Z" };
    expect(accepts(decoders.fireResult, { ...result, outcome: "skipped" })).toBe(true);
    expect(
      accepts(decoders.fireResult, {
        ...result,
        outcome: "paused",
        reason: "creator_unavailable",
      }),
    ).toBe(true);
    expect(accepts(decoders.fireResult, { ...result, outcome: "fired", deliveryId: "d1" })).toBe(
      true,
    );
    expect(accepts(decoders.fireResult, { ...result, outcome: "fired" })).toBe(false);
    expect(accepts(decoders.fireResult, { ...result, outcome: "paused" })).toBe(false);
    expect(
      accepts(decoders.fireResult, {
        ...result,
        outcome: "fired",
        deliveryId: "d1",
        envelope: envelope(),
      }),
    ).toBe(false);
  });

  it("mirrors a task whole, without the delivery an AI's own change names", () => {
    const upsert = {
      creatorUserId: "u1",
      name: "Daily digest",
      schedule: "every day at 09:00",
      enabled: true,
      nextAt: null,
      prompt: "Summarize yesterday",
    };
    expect(
      decoded(decoders.mirror, {
        botId: "b1",
        scheduleId: "s1",
        base: null,
        upsert: { ...upsert, requestDeliveryId: "d1" },
      }).upsert,
    ).toEqual(upsert);
    expect(
      accepts(decoders.mirror, {
        botId: "b1",
        scheduleId: "s1",
        base: { updatedAt: "2026-12-27T00:00:00.000Z" },
        upsert: null,
      }),
    ).toBe(true);
    const { prompt: _prompt, ...withoutPrompt } = upsert;
    expect(
      accepts(decoders.mirror, {
        botId: "b1",
        scheduleId: "s1",
        base: null,
        upsert: withoutPrompt,
      }),
    ).toBe(false);
  });

  it("fits a delivery packed to the context limits, and a full report, in one message", () => {
    const full = envelope();
    expect(accepts(decoders.delivery, { envelope: full })).toBe(true);
    expect(relayMessageJsonBytes({ envelope: full })).toBeLessThan(RELAY_MESSAGES_MAX_BODY_BYTES);

    const ids = Array.from({ length: CHAT_BOT_REPORT_LIST_MAX }, (_, n) => uuid(n));
    const report = {
      botIds: ids,
      openDeliveryIds: ids,
      scheduleKeys: ids.map((botId) => ({ botId, scheduleId: "s".repeat(64) })),
    };
    expect(accepts(decoders.report, report)).toBe(true);
    expect(relayMessageJsonBytes(report)).toBeLessThan(RELAY_MESSAGES_MAX_BODY_BYTES);
    expect(accepts(decoders.report, { ...report, botIds: [...ids, uuid(-1)] })).toBe(false);
  });
});

/** A wake-up at the limits the relay packs context to. */
function envelope(): ChatBotEnvelope {
  const perMessage = Math.floor(CHAT_BOT_CONTEXT_MAX_BYTES / CHAT_BOT_CONTEXT_MESSAGES_MAX);
  return {
    deliveryId: uuid(1),
    bot: {
      id: uuid(2),
      name: "Reviewer",
      threadId: ThreadId.make("thread-1"),
      policy: {
        mentionPolicy: "selected",
        selectedUserIds: Array.from({ length: 200 }, (_, n) => uuid(n)),
        runtimeModeCeiling: null,
        allowSchedules: true,
      },
      instructions: "审".repeat(CHAT_BOT_INSTRUCTIONS_MAX_LENGTH),
    },
    conversation: { id: uuid(3), title: "Team" },
    chain: { id: uuid(4), hop: 1 },
    triggerSeq: CHAT_BOT_CONTEXT_MESSAGES_MAX,
    trigger: { kind: "user", userId: uuid(5), username: "alice", external: false },
    rootUser: { userId: uuid(5), username: "alice", external: false },
    chainUserIds: Array.from({ length: CHAT_GROUP_MEMBERS_MAX }, (_, n) => uuid(n)),
    context: Array.from({ length: CHAT_BOT_CONTEXT_MESSAGES_MAX }, (_, n) => ({
      seq: n + 1,
      authorKind: "user" as const,
      authorId: uuid(5),
      authorName: "alice",
      body: "x".repeat(perMessage),
      replyToSeq: null,
      createdAt: "2026-12-27T00:00:00.000Z",
    })),
    omittedCount: 0,
    groupBots: Array.from({ length: CHAT_GROUP_BOTS_MAX }, (_, n) => ({
      id: uuid(n),
      name: "Bot",
    })),
    expiresAt: "2026-12-28T00:00:00.000Z",
  };
}
