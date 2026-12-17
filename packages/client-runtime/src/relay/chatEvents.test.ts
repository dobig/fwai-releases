import type { ChatMessage, RelayChatEvent } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChatConversations from "./chatConversations.ts";
import {
  CONVERSATION,
  T0,
  groupSummary,
  makeHarness,
  message,
  service,
  summary,
  until,
  watch,
} from "./testkit/chatConversations.ts";

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const preview = (m: ChatMessage) => ({
  seq: m.seq,
  authorKind: m.authorKind,
  authorId: m.authorId,
  authorUsername: m.authorUsername,
  text: m.body,
  createdAt: m.createdAt,
});

/** A message pushed as the relay renders it for usr_me, recorded on the relay too. */
const pushMessage = (
  harness: Harness,
  m: ChatMessage,
  options: { readonly store?: boolean } = {},
) =>
  Effect.gen(function* () {
    if (options.store !== false) {
      yield* Ref.update(harness.messages, (all) =>
        all.some((held) => held.seq === m.seq) ? all : [...all, m],
      );
    }
    const event: RelayChatEvent = {
      type: "chat-message",
      v: 1,
      conversationId: CONVERSATION,
      messages: [m],
      lastMessage: preview(m),
      updatedAt: m.createdAt,
      revision: 0,
    };
    yield* PubSub.publish(harness.chatChanges, event);
  });

const readsOf = (harness: Harness) =>
  SubscriptionRef.get(harness.calls).pipe(
    Effect.map((calls) => calls.filter((call) => call.startsWith("messages:"))),
  );

/** Lets the service's fibers take what was published. */
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

describe("RelayChatConversations push events", () => {
  it.effect("applies a pushed message without reading, and counts it unread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        yield* until(chat.conversations, (state) => state.loaded);
        // The first sync (newest page, then edits) finishes before anything is pushed.
        yield* settle;
        const before = yield* readsOf(harness);

        const hi = message(1, "usr_alice", "hi", null);
        yield* pushMessage(harness, hi);
        const next = yield* until(timeline, (state) => state.syncedSeq === 1);
        expect(next.messages).toEqual([hi]);
        const row = (yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.seq === 1),
        )).conversations[0]!;
        expect(row).toMatchObject({ seq: 1, unreadCount: 1, lastMessage: { text: "hi" } });

        // The same event again changes nothing.
        yield* pushMessage(harness, hi);
        yield* settle;
        expect((yield* SubscriptionRef.get(chat.conversations)).conversations[0]!.unreadCount).toBe(
          1,
        );
        expect((yield* readsOf(harness)).length).toBe(before.length);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("counts the person's own message from another device as read", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* pushMessage(harness, message(1, "usr_me", "from my phone", "phone-1"));
        const row = (yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.seq === 1),
        )).conversations[0]!;
        expect(row).toMatchObject({ lastReadSeq: 1, unreadCount: 0 });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reads after the synced seq when a pushed message leaves a gap", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "one", null)]);
      yield* Effect.gen(function* () {
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        // Two arrived; only the second was pushed to this socket.
        yield* Ref.update(harness.messages, (all) => [
          ...all,
          message(2, "usr_alice", "two", null),
        ]);
        yield* pushMessage(harness, message(3, "usr_alice", "three", null));
        const caught = yield* until(timeline, (state) => state.syncedSeq === 3);
        expect(caught.messages.map((m) => m.body)).toEqual(["one", "two", "three"]);
        expect(yield* readsOf(harness)).toContain(
          `messages:${JSON.stringify({ after: 1, limit: 200 })}`,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("remembers a message pushed before the timeline loads and reads past the page", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "one", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        // Pushed while nothing shows the conversation; the relay's page will not have it yet.
        yield* pushMessage(harness, message(2, "usr_alice", "two", null), { store: false });
        yield* settle;
        const timeline = yield* watch(CONVERSATION);
        const loaded = yield* until(timeline, (state) => state.loaded);
        // Kept as a hint, or stored at once when the push joined what the list's pull had
        // already stored on this device.
        expect(Math.max(loaded.hintedSeq, loaded.syncedSeq)).toBe(2);
        yield* settle;
        // Never past what it holds.
        const final = yield* SubscriptionRef.get(timeline);
        expect(final.messages.at(-1)?.seq ?? 0).toBe(final.syncedSeq);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("applies the next edit at once and reads the changes when one was missed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [
        message(1, "usr_alice", "a", null),
        message(2, "usr_alice", "b", null),
      ]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.syncedSeq === 2);
        yield* until(chat.conversations, (state) => state.loaded);
        yield* settle;
        const before = (yield* readsOf(harness)).length;
        const edited = yield* harness.change(1, "a!");
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-message-changed",
          v: 1,
          conversationId: CONVERSATION,
          message: edited,
          revision: 1,
        });
        const applied = yield* until(timeline, (state) => state.syncedRevision === 1);
        expect(applied.messages[0]!.body).toBe("a!");
        yield* settle;
        expect((yield* readsOf(harness)).length).toBe(before);

        // Revision 2 never arrived; 3 does.
        yield* harness.change(2, "b!");
        const third = yield* harness.change(1, "a!!");
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-message-changed",
          v: 1,
          conversationId: CONVERSATION,
          message: third,
          revision: 3,
        });
        const filled = yield* until(timeline, (state) => state.syncedRevision === 3);
        expect(filled.messages.map((m) => m.body)).toEqual(["a!!", "b!"]);
        expect(yield* readsOf(harness)).toContain(
          `messages:${JSON.stringify({ changedAfter: 1, limit: 200 })}`,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("moves the read position from another device and drops older summaries", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [
        message(1, "usr_alice", "a", null),
        message(2, "usr_alice", "b", null),
      ]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.conversations[0]?.seq === 2);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-read",
          v: 1,
          conversationId: CONVERSATION,
          lastReadSeq: 1,
        });
        expect(
          (yield* until(chat.conversations, (state) => state.conversations[0]!.lastReadSeq === 1))
            .conversations[0]!.unreadCount,
        ).toBe(1);

        const renamed = (title: string, metaRevision: number): RelayChatEvent => ({
          type: "chat-conversation",
          v: 1,
          conversation: { ...summary(2, 1), title, metaRevision },
          metaRevision,
        });
        yield* PubSub.publish(harness.chatChanges, renamed("New", 5));
        yield* until(chat.conversations, (state) => state.conversations[0]!.title === "New");
        yield* PubSub.publish(harness.chatChanges, renamed("Old", 3));
        yield* settle;
        expect((yield* SubscriptionRef.get(chat.conversations)).conversations[0]!.title).toBe(
          "New",
        );

        // Hidden on another device: off the list.
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-conversation",
          v: 1,
          conversation: { ...summary(2, 2), hidden: true, metaRevision: 6 },
          metaRevision: 6,
        });
        yield* until(chat.conversations, (state) => state.conversations.length === 0);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps the newest contacts snapshot", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.contacts, (state) => state.loaded);
        const contact = { userId: "usr_bob", username: "bob", createdAt: T0 };
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-contacts",
          v: 1,
          eventSeq: 5,
          contacts: [contact],
        });
        yield* until(chat.contacts, (state) => state.contacts.length === 1);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-contacts",
          v: 1,
          eventSeq: 4,
          contacts: [],
        });
        yield* settle;
        expect((yield* SubscriptionRef.get(chat.contacts)).contacts).toEqual([contact]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("drops a finished AI delivery and never moves one back", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("member")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.conversations.length === 2);
        const group = yield* SubscriptionRef.make(RelayChatConversations.EMPTY_CHAT_GROUP_STATE);
        yield* chat.group("g1").pipe(
          Stream.runForEach((state) => SubscriptionRef.set(group, state)),
          Effect.forkScoped,
        );
        yield* until(group, (state) => state.loaded);
        const delivery = (state: "running" | "queued" | "done", updatedAt: string) =>
          ({
            type: "chat-bot-delivery",
            v: 1,
            conversationId: "g1",
            delivery: {
              id: "d1",
              botId: "b1",
              chainId: "chain-1",
              hop: 1,
              triggerSeq: 2,
              rootUserId: "usr_me",
              state,
              createdAt: T0,
              updatedAt,
            },
          }) satisfies RelayChatEvent;
        yield* PubSub.publish(harness.chatChanges, delivery("running", "2026-12-05T10:00:02.000Z"));
        yield* until(group, (state) => state.deliveries[0]?.state === "running");
        yield* PubSub.publish(harness.chatChanges, delivery("queued", "2026-12-05T10:00:01.000Z"));
        yield* settle;
        expect((yield* SubscriptionRef.get(group)).deliveries[0]!.state).toBe("running");
        yield* PubSub.publish(harness.chatChanges, delivery("done", "2026-12-05T10:00:03.000Z"));
        yield* until(group, (state) => state.deliveries.length === 0);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps a failed AI delivery apart from open work until the group's list drops it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("member")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.conversations.length === 2);
        const group = yield* SubscriptionRef.make(RelayChatConversations.EMPTY_CHAT_GROUP_STATE);
        yield* chat.group("g1").pipe(
          Stream.runForEach((state) => SubscriptionRef.set(group, state)),
          Effect.forkScoped,
        );
        yield* until(group, (state) => state.loaded);
        const summary = {
          id: "d1",
          botId: "b1",
          chainId: "chain-1",
          hop: 1,
          triggerSeq: 2,
          rootUserId: "usr_me",
          createdAt: T0,
        } as const;
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-bot-delivery",
          v: 1,
          conversationId: "g1",
          delivery: { ...summary, state: "running", updatedAt: "2026-12-05T10:00:01.000Z" },
        });
        yield* until(group, (state) => state.deliveries.length === 1);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-bot-delivery",
          v: 1,
          conversationId: "g1",
          delivery: {
            ...summary,
            state: "failed",
            updatedAt: "2026-12-05T10:00:02.000Z",
            failure: { reason: "model_error", detail: "boom" },
          },
        });
        yield* until(group, (state) => state.failedDeliveries.length === 1);
        const failed = yield* SubscriptionRef.get(group);
        expect(failed.deliveries).toEqual([]);
        expect(failed.failedDeliveries[0]!.failure).toEqual({
          reason: "model_error",
          detail: "boom",
        });
        // Retried: the group's list comes without it.
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-group-part",
          v: 1,
          conversationId: "g1",
          metaRevision: 99,
          bots: { bots: [], deliveries: [], schedules: [], failedDeliveries: [] },
        });
        yield* until(group, (state) => state.failedDeliveries.length === 0);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
