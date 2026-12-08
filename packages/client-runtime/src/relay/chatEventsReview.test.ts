import type { ChatConversationSummary, RelayChatEvent } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { mergeChatSummary } from "./chatConversations.ts";
import {
  CONVERSATION,
  T0,
  makeHarness,
  message,
  service,
  summary,
  until,
  watch,
} from "./testkit/chatConversations.ts";

const conversationEvent = (conversation: ChatConversationSummary): RelayChatEvent => ({
  type: "chat-conversation",
  v: 1,
  conversation,
  metaRevision: conversation.metaRevision ?? 0,
});

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

describe("mergeChatSummary after review", () => {
  it("R179: takes names and state from the newer revision and progress from the further seq", () => {
    const held = { ...summary(5, 5), title: "A", metaRevision: 1 };
    const renamed = { ...summary(4, 4), title: "B", metaRevision: 2 };
    expect(mergeChatSummary(held, renamed)).toMatchObject({ title: "B", seq: 5, lastReadSeq: 5 });
    // A slower read keeps neither its old name nor its old first readable seq.
    const cleared = { ...summary(3, 3), readableFrom: 4, metaRevision: 3 };
    const stale = { ...summary(3, 1), readableFrom: 1, metaRevision: 2 };
    expect(mergeChatSummary(cleared, stale)).toMatchObject({ readableFrom: 4, unreadCount: 0 });
  });

  it("R179: deleting on this side drops the preview and unread from before it", () => {
    const held = {
      ...summary(3, 1),
      readableFrom: 1,
      metaRevision: 1,
      lastMessage: {
        seq: 3,
        authorKind: "user" as const,
        authorId: "usr_alice",
        authorUsername: "alice",
        text: "old",
        createdAt: T0,
      },
    };
    const cleared = { ...summary(3, 3), readableFrom: 4, hidden: true, metaRevision: 2 };
    expect(mergeChatSummary(held, cleared)).toMatchObject({
      lastMessage: null,
      unreadCount: 0,
      hidden: true,
      readableFrom: 4,
    });
  });
});

describe("RelayChatConversations after review", () => {
  it.effect("R179: a late answer to hiding does not undo a newer change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.hiddenGate, Option.some(gate));
        yield* Ref.set(
          harness.hiddenAnswer,
          Option.some({ ...summary(0, 0), hidden: true, metaRevision: 4 }),
        );
        const hiding = yield* chat.setHidden(CONVERSATION, true).pipe(Effect.forkScoped);
        // Meanwhile it came back with a newer revision (a message, another device).
        yield* PubSub.publish(
          harness.chatChanges,
          conversationEvent({ ...summary(0, 0), hidden: false, metaRevision: 5 }),
        );
        yield* settle;
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(hiding);
        const state = yield* SubscriptionRef.get(chat.conversations);
        expect(state.conversations.map((it) => [it.id, it.metaRevision])).toEqual([
          [CONVERSATION, 5],
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("R179: a list read in flight does not bring back what was just hidden", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.listGate, Option.some(gate));
        const reading = yield* chat.refresh.pipe(Effect.forkScoped);
        yield* until(harness.calls, (calls) => calls.filter((c) => c === "list").length === 2);
        yield* PubSub.publish(
          harness.chatChanges,
          conversationEvent({ ...summary(0, 0), hidden: true, metaRevision: 3 }),
        );
        yield* until(chat.conversations, (state) => state.conversations.length === 0);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(reading);
        expect((yield* SubscriptionRef.get(chat.conversations)).conversations).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("R181: sending in a hidden conversation puts it back on the list", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* PubSub.publish(
          harness.chatChanges,
          conversationEvent({ ...summary(0, 0), hidden: true, metaRevision: 3 }),
        );
        yield* until(chat.conversations, (state) => state.conversations.length === 0);
        yield* chat.send(CONVERSATION, "back");
        const state = yield* until(chat.conversations, (it) => it.conversations.length === 1);
        expect(state.conversations[0]).toMatchObject({ hidden: false, seq: 1, unreadCount: 0 });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("R181: deleting on another device trims a conversation this list never held", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [
        message(1, "usr_alice", "one", null),
        message(2, "usr_alice", "two", null),
      ]);
      yield* Effect.gen(function* () {
        const timeline = yield* watch("c2");
        yield* until(timeline, (state) => state.syncedSeq === 2);
        yield* PubSub.publish(
          harness.chatChanges,
          conversationEvent({
            ...summary(2, 2),
            id: "c2",
            hidden: true,
            readableFrom: 3,
            metaRevision: 1,
          }),
        );
        yield* until(timeline, (state) => state.messages.length === 0);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("R187: a slow list read does not hide one that came back meanwhile", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        const hidden = { ...summary(0, 0), hidden: true, metaRevision: 3 };
        yield* PubSub.publish(harness.chatChanges, conversationEvent(hidden));
        yield* until(chat.conversations, (state) => state.conversations.length === 0);
        // The list (shown and hidden in one read) is read while it still says hidden.
        yield* Ref.set(harness.listAnswer, Option.some(hidden));
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.listGate, Option.some(gate));
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
        yield* until(harness.calls, (calls) => calls.filter((c) => c === "list").length === 2);
        yield* PubSub.publish(
          harness.chatChanges,
          conversationEvent({ ...summary(0, 0), hidden: false, metaRevision: 4 }),
        );
        yield* until(chat.conversations, (state) => state.conversations.length === 1);
        yield* Ref.set(harness.listGate, Option.none());
        yield* Deferred.succeed(gate, undefined);
        yield* settle;
        yield* settle;
        expect((yield* SubscriptionRef.get(chat.hiddenConversations)).conversations).toEqual([]);
        expect((yield* SubscriptionRef.get(chat.conversations)).conversations).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("R187: the list read fills the hidden list, and one shown again leaves it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* Ref.set(
          harness.listAnswer,
          Option.some({ ...summary(0, 0), hidden: true, metaRevision: 3 }),
        );
        yield* chat.refresh;
        const tucked = yield* until(
          chat.hiddenConversations,
          (state) => state.conversations.length === 1,
        );
        expect(tucked.loaded).toBe(true);
        // No separate read: the hidden list came with the list.
        yield* chat.loadHidden;
        expect(yield* SubscriptionRef.get(harness.calls)).not.toContain("hidden-list");
        // Shown again elsewhere (a message on another device), read from the list.
        yield* Ref.set(
          harness.listAnswer,
          Option.some({ ...summary(0, 0), hidden: false, metaRevision: 5 }),
        );
        yield* chat.refresh;
        yield* until(chat.conversations, (state) => state.conversations.length === 1);
        expect((yield* SubscriptionRef.get(chat.hiddenConversations)).conversations).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
