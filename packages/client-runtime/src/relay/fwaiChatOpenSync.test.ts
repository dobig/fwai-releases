import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChatConversations from "./chatConversations.ts";
import { type ChatStoreFactory, makeTestChatStoreFactory } from "./fwaiChatStore.ts";
import {
  CONVERSATION,
  groupSummary,
  makeHarness,
  message,
  service,
  until,
  watch,
} from "./testkit/chatConversations.ts";

// An opened conversation is read at once, not behind a pass stuck on a dead connection,
// and coming back reads what is shown even when the push channel still looks open.

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const GROUP = "g1";
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 40 }));
const count = (harness: Harness, matches: (call: string) => boolean) =>
  SubscriptionRef.get(harness.calls).pipe(Effect.map((calls) => calls.filter(matches).length));
const isMessages = (call: string) => call.startsWith("messages:");
const isGroup = (call: string) => call === `group-invitations:${GROUP}`;
const isList = (call: string) => call === "list";
const delivered = (seq: number) =>
  `delivered:${JSON.stringify([{ conversationId: CONVERSATION, from: 1, seq }])}`;
const callsReach = (harness: Harness, matches: (call: string) => boolean, n: number) =>
  until(harness.calls, (calls) => calls.filter(matches).length >= n);

const woke = (harness: Harness, socketOpen: boolean) =>
  PubSub.publish(harness.chatChanges, { type: "catch-up", reason: "woke", socketOpen });

const openGroup = (chat: RelayChatConversations.RelayChatConversations["Service"]) =>
  Effect.gen(function* () {
    const latest = yield* SubscriptionRef.make(RelayChatConversations.EMPTY_CHAT_GROUP_STATE);
    yield* chat.group(GROUP).pipe(
      Stream.runForEach((state) => SubscriptionRef.set(latest, state)),
      Effect.forkScoped,
    );
    return latest;
  });

/** The test store, whose reads wait while `held` is set. */
function heldStore() {
  const base = makeTestChatStoreFactory().factory;
  const gate: { held?: Promise<void> } = {};
  const factory: ChatStoreFactory = {
    ...base,
    open: async (account) => {
      const handle = await base.open(account);
      return {
        ...handle,
        meta: async (id) => {
          await gate.held;
          return handle.meta(id);
        },
        range: async (id, bounds) => {
          await gate.held;
          return handle.range(id, bounds);
        },
      };
    },
  };
  return { factory, gate };
}

/** Holds the store's reads until the returned function is called. */
function hold(gate: { held?: Promise<void> }) {
  let release = () => {};
  gate.held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

describe("opening a conversation", () => {
  it.effect("reads it and its group at once while a pass waits on a hung request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("member")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.conversations.length === 2);
        yield* settle;

        // A catch-up pass starts and hangs on its list read, as on a dead connection.
        const hung = yield* Deferred.make<void>();
        yield* Ref.set(harness.listGate, Option.some(hung));
        const lists = yield* count(harness, isList);
        yield* PubSub.publish(harness.chatChanges, {
          type: "catch-up",
          reason: "opened",
          socketOpen: true,
        });
        yield* callsReach(harness, isList, lists + 1);
        yield* Ref.set(harness.messages, [message(1, "usr_alice", "the AI replied", null)]);
        const groupReads = yield* count(harness, isGroup);

        const timeline = yield* watch(CONVERSATION);
        yield* openGroup(chat);
        const shown = yield* until(timeline, (state) => state.syncedSeq === 1);
        expect(shown.messages.map((m) => m.body)).toEqual(["the AI replied"]);
        yield* callsReach(harness, isGroup, groupReads + 1);
        expect(yield* Deferred.isDone(hung)).toBe(false);
        yield* Deferred.succeed(hung, undefined);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reads what is shown on coming back, even with the push channel open", () =>
    Effect.gen(function* () {
      // A device that keeps history vouches for delivery, so what it reads is acknowledged.
      const harness = yield* makeHarness({ store: makeTestChatStoreFactory().factory });
      yield* Ref.set(harness.groups, [groupSummary("member")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.conversations.length === 2);
        const woke = PubSub.publish(harness.chatChanges, {
          type: "catch-up",
          reason: "woke",
          socketOpen: true,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const timeline = yield* watch(CONVERSATION);
            const group = yield* openGroup(chat);
            yield* until(timeline, (state) => state.loaded);
            yield* until(group, (state) => state.loaded);
            yield* settle;
            const lists = yield* count(harness, isList);
            const groupReads = yield* count(harness, isGroup);

            // Sent while the app was away; the hint died with the connection.
            yield* Ref.set(harness.messages, [message(1, "usr_alice", "missed", null)]);
            yield* woke;
            yield* until(timeline, (state) => state.syncedSeq === 1);
            yield* callsReach(harness, isGroup, groupReads + 1);
            yield* callsReach(harness, (call) => call === delivered(1), 1);
            yield* settle;
            // Only what is shown: the list waits for the reconnect.
            expect(yield* count(harness, isList)).toBe(lists);
          }),
        );
        yield* settle;

        const messageReads = yield* count(harness, isMessages);
        const groupReads = yield* count(harness, isGroup);
        const lists = yield* count(harness, isList);
        yield* Ref.set(harness.messages, [
          message(1, "usr_alice", "missed", null),
          message(2, "usr_alice", "unseen", null),
        ]);
        yield* woke;
        yield* settle;
        expect(yield* count(harness, isMessages)).toBe(messageReads);
        expect(yield* count(harness, isGroup)).toBe(groupReads);
        expect(yield* count(harness, isList)).toBe(lists);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("never reads one conversation twice at once from the open path and the loop", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        yield* until(chat.conversations, (state) => state.loaded);
        yield* settle;
        yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);

        // The loop's read of the conversation hangs while holding it.
        const hung = yield* Deferred.make<void>();
        yield* Ref.set(harness.messagesGate, Option.some(hung));
        const reads = yield* count(harness, isMessages);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-changed",
          conversationId: CONVERSATION,
          seq: 1,
        });
        yield* callsReach(harness, isMessages, reads + 1);

        // Coming back reads the shown conversation, after the loop's read and not beside it.
        yield* PubSub.publish(harness.chatChanges, {
          type: "catch-up",
          reason: "woke",
          socketOpen: true,
        });
        yield* settle;
        expect(yield* count(harness, isMessages)).toBe(reads + 1);

        yield* Deferred.succeed(hung, undefined);
        const shown = yield* until(timeline, (state) => state.syncedSeq === 1);
        expect(shown.messages.map((m) => m.body)).toEqual(["hi"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("never reads one group twice at once from the open path and the loop", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("member")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.conversations.length === 2);
        const group = yield* openGroup(chat);
        yield* until(group, (state) => state.loaded);
        yield* settle;

        // The loop's read of the group hangs; an older answer must not land after a newer one.
        const hung = yield* Deferred.make<void>();
        yield* Ref.set(harness.groupGate, Option.some(hung));
        const reads = yield* count(harness, isGroup);
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed", conversationId: GROUP });
        yield* callsReach(harness, isGroup, reads + 1);

        yield* woke(harness, true);
        yield* settle;
        expect(yield* count(harness, isGroup)).toBe(reads + 1);

        yield* Deferred.succeed(hung, undefined);
        yield* callsReach(harness, isGroup, reads + 2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("still reads a conversation whose screen closed before the device read finished", () =>
    Effect.gen(function* () {
      const store = heldStore();
      const harness = yield* makeHarness({ store: store.factory });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* settle;
        yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
        const reads = yield* count(harness, isMessages);

        const release = hold(store.gate);
        yield* Effect.scoped(watch(CONVERSATION).pipe(Effect.andThen(settle)));
        release();
        yield* callsReach(harness, isMessages, reads + 1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
