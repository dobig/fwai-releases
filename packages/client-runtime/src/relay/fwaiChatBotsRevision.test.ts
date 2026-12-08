import type { ChatMessage, RelayChatEvent } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { CONVERSATION, makeHarness, message, service, until } from "./testkit/chatConversations.ts";

// The cue to read the owner's environments' group AIs again: pushed, never polled.

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

const systemMessage = (seq: number, type: "bot_removed" | "renamed"): ChatMessage => ({
  ...message(seq, "usr_alice", "", null),
  authorKind: "system",
  system: { type, actor: { userId: "usr_alice", username: "alice" } },
});

describe("RelayChatConversations botsRevision", () => {
  it.effect("moves on a pushed group part with AIs, even with the group's details closed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* settle;
        const before = yield* SubscriptionRef.get(chat.botsRevision);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-group-part",
          v: 1,
          conversationId: "g-closed",
          metaRevision: 3,
          bots: { bots: [], deliveries: [], schedules: [] },
        } satisfies RelayChatEvent);
        yield* until(chat.botsRevision, (value) => value > before);

        const after = yield* SubscriptionRef.get(chat.botsRevision);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-group-part",
          v: 1,
          conversationId: "g-closed",
          metaRevision: 4,
          links: [],
        } satisfies RelayChatEvent);
        yield* settle;
        expect(yield* SubscriptionRef.get(chat.botsRevision)).toBe(after);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("moves when a pushed batch removes an AI before its last message", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* settle;
        const push = (messages: ReadonlyArray<ChatMessage>) =>
          PubSub.publish(harness.chatChanges, {
            type: "chat-message",
            v: 1,
            conversationId: CONVERSATION,
            messages,
            lastMessage: {
              seq: messages.at(-1)!.seq,
              authorKind: messages.at(-1)!.authorKind,
              authorId: messages.at(-1)!.authorId,
              authorUsername: messages.at(-1)!.authorUsername,
              text: messages.at(-1)!.body,
              createdAt: messages.at(-1)!.createdAt,
            },
            updatedAt: messages.at(-1)!.createdAt,
            revision: 0,
          } satisfies RelayChatEvent);

        const before = yield* SubscriptionRef.get(chat.botsRevision);
        yield* push([systemMessage(1, "renamed"), message(2, "usr_alice", "hi", null)]);
        yield* settle;
        expect(yield* SubscriptionRef.get(chat.botsRevision)).toBe(before);

        yield* push([systemMessage(3, "bot_removed"), message(4, "usr_alice", "bye", null)]);
        yield* until(chat.botsRevision, (value) => value > before);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
