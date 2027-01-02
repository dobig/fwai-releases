import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ChatBot,
  ChatBotPolicy,
  chatBotConcurrentDeliveries,
  chatBotConcurrentDeliveriesFields,
  DEFAULT_CHAT_BOT_POLICY,
} from "./chatBots.ts";
import {
  FwaiClientGroupAiOperation,
  FwaiGroupAiToolInput,
  fwaiGroupAiPolicyChange,
  mergedChatBotPolicy,
} from "./groupAiTools.ts";

// As released before `maxConcurrentDeliveries`: the same structs, at most five and no other field.
const { maxConcurrentDeliveries: _, ...releasedFields } = ChatBotPolicy.fields;
const ReleasedPolicy = Schema.Struct({
  ...releasedFields,
  concurrentDeliveries: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(5)),
  ),
});
const decodeReleasedBot = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ ...ChatBot.fields, policy: ReleasedPolicy })),
);
const BotJson = Schema.fromJsonString(ChatBot);
const encodeBot = Schema.encodeSync(BotJson);
const decodeBotJson = Schema.decodeSync(BotJson);
const decodeBot = Schema.decodeSync(ChatBot);
const isPolicy = Schema.is(ChatBotPolicy);
const decodeToolInput = Schema.decodeSync(FwaiGroupAiToolInput);
const encodeOperation = Schema.encodeSync(FwaiClientGroupAiOperation);

const botWith = (policy: ChatBotPolicy) =>
  decodeBot({
    id: "bot-1",
    conversationId: "group-1",
    name: "Helper",
    ownerUserId: "user-owner",
    ownerUsername: "owner",
    environmentId: "environment-1",
    threadId: "thread-1",
    status: "active",
    pausedReason: null,
    policy,
    createdSeq: 1,
    lastReplySeq: null,
    createdAt: "2026-12-01T00:00:00.000Z",
  });

describe("requests at once", () => {
  it("reads as 20 here and as 5 in a release that takes at most five", () => {
    const wire = encodeBot(
      botWith({ ...DEFAULT_CHAT_BOT_POLICY, ...chatBotConcurrentDeliveriesFields(20) }),
    );
    expect(chatBotConcurrentDeliveries(decodeBotJson(wire).policy)).toBe(20);
    expect(decodeReleasedBot(wire).policy).toEqual({
      ...DEFAULT_CHAT_BOT_POLICY,
      concurrentDeliveries: 5,
    });
    // Why the larger number has its own field.
    const plain = JSON.parse(wire);
    plain.policy.concurrentDeliveries = 20;
    expect(() => decodeReleasedBot(JSON.stringify(plain))).toThrow();
  });

  it("takes whole numbers from 1 to 100", () => {
    const accepts = (count: number) =>
      isPolicy({ ...DEFAULT_CHAT_BOT_POLICY, maxConcurrentDeliveries: count });
    expect([1, 100].map(accepts)).toEqual([true, true]);
    expect([0, 101, 2.5].map(accepts)).toEqual([false, false, false]);
  });

  it("goes from the agent tool to clients of either release", () => {
    const input = decodeToolInput({
      action: "update",
      botId: "bot-1",
      policy: { concurrentDeliveries: 20 },
    });
    const change = fwaiGroupAiPolicyChange(input.policy!);
    const operation = encodeOperation({
      op: "update_bot",
      conversationId: "group-1",
      botId: input.botId!,
      change: { policy: change },
    });
    expect(operation).toMatchObject({
      change: { policy: { concurrentDeliveries: 5, maxConcurrentDeliveries: 20 } },
    });
    const large = mergedChatBotPolicy(DEFAULT_CHAT_BOT_POLICY, change);
    expect(chatBotConcurrentDeliveries(large)).toBe(20);
    expect(chatBotConcurrentDeliveries(mergedChatBotPolicy(large, { allowSchedules: false }))).toBe(
      20,
    );
    // An older environment sends its number alone, five too, which reads as the cap of 20.
    expect(mergedChatBotPolicy(large, { concurrentDeliveries: 5 })).toMatchObject({
      concurrentDeliveries: 5,
      maxConcurrentDeliveries: 5,
    });
  });
});
