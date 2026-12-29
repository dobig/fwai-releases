import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";

import type { ChatTimelineState } from "./chatConversations.ts";
import {
  makeOutboxHandle,
  makeTestChatOutboxFactory,
  memoryChatOutbox,
  type ChatOutboxFactory,
  type ChatOutboxRow,
} from "./fwaiChatOutbox.ts";
import { makeTestChatStoreFactory } from "./fwaiChatStore.ts";
import * as FwaiClientSync from "./fwaiSync/clientSyncService.ts";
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

// The send queue on the clients' message channel: messages written offline are kept on the
// device, survive a restart and go out once each, in order; nothing is sent twice whatever is
// lost, and nothing of one account is shown or sent for another.

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 40 }));
const drained = Effect.gen(function* () {
  const sync = yield* FwaiClientSync.FwaiClientSync;
  for (let i = 0; i < 3; i++) {
    yield* settle;
    yield* sync.idle;
  }
});
const sendsOf = (harness: Harness) =>
  SubscriptionRef.get(harness.calls).pipe(
    Effect.map((calls) =>
      calls.filter((call) => call.startsWith("sync-send:") || call.startsWith("send:")),
    ),
  );
const bodies = (harness: Harness) =>
  Ref.get(harness.messages).pipe(Effect.map((all) => all.map((m) => m.body)));
const pendingOf = (state: ChatTimelineState) =>
  state.pending.map((item) => `${item.body}:${item.status}`);

/** The network goes and comes back, as the connectivity service and the push channel tell it. */
const goOffline = (harness: Harness) =>
  Ref.set(harness.online, false).pipe(
    Effect.andThen(PubSub.publish(harness.connectivityChanges, "offline")),
  );
const goOnline = (harness: Harness) =>
  Effect.gen(function* () {
    yield* Ref.set(harness.online, true);
    yield* PubSub.publish(harness.connectivityChanges, "online");
    const sync = yield* FwaiClientSync.FwaiClientSync;
    yield* sync.wake("network");
  });

/** A device with a persistent history and outbox, started as often as a test kills it. */
const device = Effect.gen(function* () {
  const stores = makeTestChatStoreFactory();
  const outboxes = makeTestChatOutboxFactory();
  const harness = yield* makeHarness({
    sync: "dev",
    store: stores.factory,
    outbox: outboxes.factory,
  });
  const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
    program.pipe(Effect.provide(harness.layer), Effect.scoped);
  return { harness, stores, outboxes, run };
});

const rowsOf = (outboxes: ReturnType<typeof makeTestChatOutboxFactory>, account = "usr_me") => [
  ...(outboxes.accounts.get(account)?.values() ?? []),
];

/** The conversation open and read, then the network gone. */
const openedOffline = (harness: Harness) =>
  Effect.gen(function* () {
    const timeline = yield* watch(CONVERSATION);
    yield* until(timeline, (state) => state.loaded);
    yield* drained;
    yield* goOffline(harness);
    return timeline;
  });

const row = (clientMessageId: string, body: string, attemptAt: number): ChatOutboxRow => ({
  clientMessageId,
  conversationId: CONVERSATION,
  body,
  mentions: [],
  createdAt: T0,
  order: 1,
  messageId: "00000000-0000-4000-8000-000000000001",
  attemptAt,
  state: "queued",
  maybeSent: false,
});

describe("chat's send queue on the message channel", () => {
  it.effect(
    "offline messages survive a restart and go out once each, in order; the AI one wakes once",
    () =>
      Effect.gen(function* () {
        const { harness, outboxes, run } = yield* device;
        yield* run(
          Effect.gen(function* () {
            const chat = yield* service;
            const timeline = yield* openedOffline(harness);
            yield* chat.send(CONVERSATION, "one");
            yield* chat.send(CONVERSATION, "two");
            yield* chat.send(CONVERSATION, "ask", [{ kind: "bot", id: "b1" }]);
            const waiting = yield* until(timeline, (state) => state.pending.length === 3);
            expect(pendingOf(waiting)).toEqual(["one:waiting", "two:waiting", "ask:waiting"]);
            yield* drained;
            expect(yield* sendsOf(harness)).toEqual([]);
          }),
        );
        // Killed: what was written is on the device.
        expect(rowsOf(outboxes).map((it) => it.state)).toEqual(["queued", "queued", "queued"]);

        yield* run(
          Effect.gen(function* () {
            const timeline = yield* watch(CONVERSATION);
            const shown = yield* until(timeline, (state) => state.pending.length === 3);
            expect(pendingOf(shown)).toEqual(["one:waiting", "two:waiting", "ask:waiting"]);
            yield* goOnline(harness);
            const sent = yield* until(
              timeline,
              (state) => state.pending.length === 0 && state.messages.length === 3,
            );
            expect(sent.messages.map((m) => m.body)).toEqual(["one", "two", "ask"]);
            yield* drained;
          }),
        );
        const sends = yield* sendsOf(harness);
        expect(sends.filter((call) => call.startsWith("send:"))).toEqual([]);
        expect(sends).toHaveLength(3);
        expect(yield* bodies(harness)).toEqual(["one", "two", "ask"]);
        const ask = (yield* Ref.get(harness.messages)).at(-1)!;
        expect(yield* Ref.get(harness.wakes)).toEqual([ask.clientMessageId]);
        expect(rowsOf(outboxes)).toEqual([]);
      }),
  );

  it.effect("a lost answer, the old endpoint after it and a second tab still store it once", () =>
    Effect.gen(function* () {
      const { harness, outboxes } = yield* device;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const tabA = yield* Layer.build(harness.layer);
          const tabB = yield* Layer.build(harness.layer);
          const timelineA = yield* openedOffline(harness).pipe(Effect.provideContext(tabA));
          const timelineB = yield* watch(CONVERSATION).pipe(Effect.provideContext(tabB));
          yield* until(timelineB, (state) => state.loaded);

          // Written in tab A offline; tab B finds it when the network is back. The relay stores
          // it, and no answer of the channel reaches either tab.
          yield* Effect.flatMap(service, (chat) => chat.send(CONVERSATION, "both")).pipe(
            Effect.provideContext(tabA),
          );
          yield* until(timelineA, (state) => state.pending.length === 1);
          yield* Ref.set(harness.syncLoseAnswers, 1_000);
          yield* goOnline(harness).pipe(Effect.provideContext(tabA));
          yield* Effect.flatMap(FwaiClientSync.FwaiClientSync, (sync) => sync.wake("network")).pipe(
            Effect.provideContext(tabB),
          );
          yield* drained.pipe(Effect.provideContext(tabA));
          yield* drained.pipe(Effect.provideContext(tabB));
          const asked = (yield* sendsOf(harness)).length;
          expect(asked).toBeGreaterThanOrEqual(1);
          // Then the relay turns out to be an older one: the old endpoint finds it by its id.
          yield* Ref.set(harness.syncClosed, true);
          yield* TestClock.adjust("2 minutes");
          yield* drained.pipe(Effect.provideContext(tabA));
          yield* drained.pipe(Effect.provideContext(tabB));
          yield* until(timelineA, (state) => state.pending.length === 0);
          yield* until(timelineB, (state) => state.pending.length === 0);
        }),
      );
      expect(yield* bodies(harness)).toEqual(["both"]);
      expect((yield* sendsOf(harness)).some((call) => call.startsWith("send:"))).toBe(true);
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("a day without an answer shows as not sent; sent again by hand it is judged anew", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          const timeline = yield* openedOffline(harness);
          yield* chat.send(CONVERSATION, "late");
          yield* until(timeline, (state) => pendingOf(state).join() === "late:waiting");
          yield* TestClock.adjust("23 hours");
          yield* settle;
          expect(pendingOf(yield* SubscriptionRef.get(timeline))).toEqual(["late:waiting"]);
          yield* TestClock.adjust("1 hour");
          const failed = yield* until(timeline, (state) => state.pending[0]?.status === "failed");
          expect(failed.pending[0]!.failure).toBe("failed");
          const unsent = yield* until(chat.conversations, (state) => state.unsent.size > 0);
          expect(unsent.unsent.get(CONVERSATION)).toBe(1);

          // Back online it is not sent by itself; a refusal is final for that attempt only.
          yield* goOnline(harness);
          yield* drained;
          expect(yield* sendsOf(harness)).toEqual([]);
          const clientMessageId = failed.pending[0]!.clientMessageId;
          yield* Ref.set(harness.syncSendRefusal, Option.some("not_contact"));
          yield* chat.retry(CONVERSATION, clientMessageId);
          const refused = yield* until(
            timeline,
            (state) => state.pending[0]?.failure === "not_contact",
          );
          expect(refused.pending[0]!.status).toBe("failed");
          yield* Ref.set(harness.syncSendRefusal, Option.none());
          yield* chat.retry(CONVERSATION, clientMessageId);
          yield* until(timeline, (state) => state.pending.length === 0);
          yield* drained;
        }),
      );
      expect(yield* bodies(harness)).toEqual(["late"]);
      const sends = yield* sendsOf(harness);
      expect(sends).toHaveLength(2);
      expect(new Set(sends).size).toBe(1);
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("a clock set back never gives a message more than a day", () =>
    Effect.gen(function* () {
      const { harness, stores, outboxes, run } = yield* device;
      // Written by an earlier run: its history is on the device too.
      yield* Effect.promise(() => stores.factory.open("usr_me"));
      const now = yield* Clock.currentTimeMillis;
      const future = row("cm-future", "from the future", now + 10 * 24 * 60 * 60 * 1_000);
      outboxes.accounts.set("usr_me", new Map([[future.clientMessageId, future]]));
      yield* Ref.set(harness.online, false);
      yield* run(
        Effect.gen(function* () {
          const timeline = yield* watch(CONVERSATION);
          yield* until(timeline, (state) => pendingOf(state).join() === "from the future:waiting");
          yield* TestClock.adjust("24 hours");
          yield* until(timeline, (state) => state.pending[0]?.status === "failed");
        }),
      );
      expect(rowsOf(outboxes)[0]!.attemptAt).toBe(now);
    }),
  );

  it.effect("sent but not read yet, its bubble stays; it goes once the history holds it", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          const timeline = yield* watch(CONVERSATION);
          yield* until(timeline, (state) => state.loaded);
          // The conversation cannot be read now: the send lands, its message is not read.
          yield* Ref.set(harness.syncGone, new Set([CONVERSATION]));
          yield* chat.send(CONVERSATION, "kept");
          const sent = yield* until(timeline, (state) => state.pending[0]?.status === "sent");
          expect(sent.pending[0]!.seq).toBe(1);
          yield* drained;
          expect(pendingOf(yield* SubscriptionRef.get(timeline))).toEqual(["kept:sent"]);
          expect(rowsOf(outboxes).map((it) => it.state)).toEqual(["sent"]);
        }),
      );
      // Restarted: only read, never sent again; once read, the bubble goes.
      yield* Ref.set(harness.syncGone, new Set());
      yield* run(
        Effect.gen(function* () {
          const timeline = yield* watch(CONVERSATION);
          const read = yield* until(
            timeline,
            (state) => state.pending.length === 0 && state.messages.length === 1,
          );
          expect(read.messages[0]!.body).toBe("kept");
          yield* drained;
        }),
      );
      expect(yield* sendsOf(harness)).toHaveLength(1);
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("a sent bubble below what a clear left readable goes", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          const timeline = yield* watch(CONVERSATION);
          yield* until(timeline, (state) => state.loaded);
          yield* Ref.set(harness.syncGone, new Set([CONVERSATION]));
          yield* chat.send(CONVERSATION, "cleared");
          yield* until(timeline, (state) => state.pending[0]?.status === "sent");
          // Cleared on another device: readable from past it now.
          yield* PubSub.publish(harness.chatChanges, {
            type: "chat-conversation",
            v: 1,
            metaRevision: 5,
            conversation: { ...summary(1, 1), readableFrom: 2 },
          });
          yield* until(timeline, (state) => state.pending.length === 0);
        }),
      );
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("a row goes once its message is read, its conversation closed and the row failed", () =>
    Effect.gen(function* () {
      const { harness, stores, outboxes, run } = yield* device;
      yield* Effect.promise(() => stores.factory.open("usr_me"));
      const earlier = { ...row("cm-landed", "landed after all", 0), state: "failed" as const };
      outboxes.accounts.set("usr_me", new Map([[earlier.clientMessageId, earlier]]));
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          yield* until(chat.conversations, (state) => state.unsent.get(CONVERSATION) === 1);
          yield* drained;
          // An earlier attempt had landed; its message comes in while the conversation is closed.
          const landed = message(1, "usr_me", earlier.body, earlier.clientMessageId);
          yield* Ref.set(harness.messages, [landed]);
          yield* PubSub.publish(harness.chatChanges, {
            type: "chat-message",
            v: 1,
            conversationId: CONVERSATION,
            messages: [landed],
            lastMessage: null,
            updatedAt: landed.createdAt,
            revision: 0,
          });
          yield* until(chat.conversations, (state) => state.unsent.size === 0);
          yield* drained;
        }),
      );
      expect(rowsOf(outboxes)).toEqual([]);
      expect(yield* sendsOf(harness)).toEqual([]);
    }),
  );

  it.effect(
    "after a restart, a row whose message the history holds shows once and never goes",
    () =>
      Effect.gen(function* () {
        const { harness, outboxes, run } = yield* device;
        const landed = message(1, "usr_me", "stored before the kill", "cm-stored");
        yield* Ref.set(harness.messages, [landed]);
        yield* run(
          Effect.gen(function* () {
            const timeline = yield* watch(CONVERSATION);
            yield* until(timeline, (state) => state.messages.length === 1);
            yield* drained;
          }),
        );
        // Killed after the history stored it, before its row went.
        const now = yield* Clock.currentTimeMillis;
        const kept = row(landed.clientMessageId!, landed.body, now);
        outboxes.accounts.set("usr_me", new Map([[kept.clientMessageId, kept]]));
        yield* run(
          Effect.gen(function* () {
            const timeline = yield* watch(CONVERSATION);
            yield* until(timeline, (state) => state.loaded && state.messages.length === 1);
            yield* drained;
            const shown = yield* SubscriptionRef.get(timeline);
            expect(shown.messages.map((m) => m.body)).toEqual([landed.body]);
            expect(shown.pending).toEqual([]);
          }),
        );
        expect(yield* sendsOf(harness)).toEqual([]);
        expect(rowsOf(outboxes)).toEqual([]);
      }),
  );

  it.effect("a clear the conversation list brings drops a sent bubble below it", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          const sync = yield* FwaiClientSync.FwaiClientSync;
          const timeline = yield* watch(CONVERSATION);
          yield* until(timeline, (state) => state.loaded);
          yield* Ref.set(harness.syncMessagesGone, new Set([CONVERSATION]));
          yield* chat.send(CONVERSATION, "cleared");
          yield* until(timeline, (state) => state.pending[0]?.status === "sent");
          yield* drained;
          // Cleared on another device; this one learns it from the list alone.
          yield* Ref.set(harness.listAnswer, Option.some({ ...summary(1, 1), readableFrom: 2 }));
          yield* sync.wake("foreground");
          yield* until(timeline, (state) => state.pending.length === 0);
          yield* drained;
        }),
      );
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("after a restart, a sent row below what a clear left readable goes unshown", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* Ref.set(harness.syncMessagesGone, new Set([CONVERSATION]));
      yield* Ref.set(harness.listAnswer, Option.some({ ...summary(1, 1), readableFrom: 2 }));
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          yield* until(chat.conversations, (state) => state.loaded);
          yield* drained;
        }),
      );
      // Its clear is stored; the row of a message below it is still on the device.
      const sent = { ...row("cm-below", "below the clear", 0), state: "sent" as const, seq: 1 };
      outboxes.accounts.set("usr_me", new Map([[sent.clientMessageId, sent]]));
      yield* Ref.set(harness.online, false);
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          const timeline = yield* watch(CONVERSATION);
          const shown = yield* Ref.make<ReadonlyArray<string>>([]);
          yield* SubscriptionRef.changes(timeline).pipe(
            Stream.runForEach((state) => Ref.update(shown, (all) => [...all, ...pendingOf(state)])),
            Effect.forkScoped,
          );
          yield* until(chat.conversations, (state) => state.conversations.length === 1);
          yield* drained;
          expect(pendingOf(yield* SubscriptionRef.get(timeline))).toEqual([]);
          expect((yield* Ref.get(shown)).filter((item) => item.endsWith(":sent"))).toEqual([]);
        }),
      );
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("a resend answered with a seq a clear already passed leaves no bubble", () =>
    Effect.gen(function* () {
      const { harness, stores, outboxes, run } = yield* device;
      yield* Effect.promise(() => stores.factory.open("usr_me"));
      // An earlier attempt landed as seq 1; the conversation was cleared past it since.
      const queued = row("cm-resent", "resent", 0);
      yield* Ref.set(harness.messages, [message(1, "usr_me", queued.body, queued.clientMessageId)]);
      yield* Ref.set(harness.syncMessagesGone, new Set([CONVERSATION]));
      yield* Ref.set(harness.listAnswer, Option.some({ ...summary(1, 1), readableFrom: 2 }));
      outboxes.accounts.set("usr_me", new Map([[queued.clientMessageId, queued]]));
      yield* run(
        Effect.gen(function* () {
          const timeline = yield* watch(CONVERSATION);
          const shown = yield* Ref.make<ReadonlyArray<string>>([]);
          yield* SubscriptionRef.changes(timeline).pipe(
            Stream.runForEach((state) => Ref.update(shown, (all) => [...all, ...pendingOf(state)])),
            Effect.forkScoped,
          );
          yield* until(harness.calls, (calls) =>
            calls.includes(`sync-send:${queued.clientMessageId}`),
          );
          yield* drained;
          expect(pendingOf(yield* SubscriptionRef.get(timeline))).toEqual([]);
          // Never shown as sent: its seq is below what the clear left readable.
          expect((yield* Ref.get(shown)).filter((item) => item.endsWith(":sent"))).toEqual([]);
        }),
      );
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("deleted before it went, it is never sent; one that left may have been sent", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          const timeline = yield* openedOffline(harness);
          yield* chat.send(CONVERSATION, "never");
          const waiting = yield* until(timeline, (state) => state.pending.length === 1);
          expect(waiting.pending[0]!.maybeSent).toBeUndefined();
          yield* chat.discard(CONVERSATION, waiting.pending[0]!.clientMessageId);
          yield* until(timeline, (state) => state.pending.length === 0);
          yield* goOnline(harness);
          yield* drained;
          expect(yield* sendsOf(harness)).toEqual([]);

          // Its answer lost and its read gone: it may be in the conversation already.
          yield* Ref.set(harness.syncLoseAnswers, 1);
          yield* Ref.set(harness.syncGone, new Set([CONVERSATION]));
          yield* chat.send(CONVERSATION, "maybe");
          const unanswered = yield* until(
            timeline,
            (state) =>
              state.pending[0]?.status === "waiting" && state.pending[0].maybeSent === true,
          );
          yield* chat.discard(CONVERSATION, unanswered.pending[0]!.clientMessageId);
          yield* until(timeline, (state) => state.pending.length === 0);
          yield* TestClock.adjust("2 minutes");
          yield* drained;
        }),
      );
      expect(yield* sendsOf(harness)).toHaveLength(1);
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("another account never sees nor sends them; back on the first, they go", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          const timeline = yield* openedOffline(harness);
          yield* chat.send(CONVERSATION, "mine");
          yield* until(timeline, (state) => state.pending.length === 1);

          yield* Ref.set(harness.account, "usr_other");
          yield* SubscriptionRef.update(harness.preferences, (it) => ({
            ...it,
            accountId: "usr_other",
          }));
          yield* until(timeline, (state) => state.pending.length === 0);
          yield* goOnline(harness);
          yield* drained;
          expect(yield* sendsOf(harness)).toEqual([]);
          expect(pendingOf(yield* SubscriptionRef.get(timeline))).toEqual([]);
          expect(rowsOf(outboxes, "usr_other")).toEqual([]);

          yield* Ref.set(harness.account, "usr_me");
          yield* SubscriptionRef.update(harness.preferences, (it) => ({
            ...it,
            accountId: "usr_me",
          }));
          // Its screen opened again for this account.
          const reopened = yield* watch(CONVERSATION);
          yield* until(reopened, (state) => state.messages.some((m) => m.body === "mine"));
          yield* drained;
        }),
      );
      expect(yield* bodies(harness)).toEqual(["mine"]);
    }),
  );

  it.effect("an outbox without its history (deleted by older code) is dropped unsent", () =>
    Effect.gen(function* () {
      const { harness, stores, outboxes, run } = yield* device;
      const orphan = row("cm-orphan", "left behind", 0);
      outboxes.accounts.set("usr_me", new Map([[orphan.clientMessageId, orphan]]));
      expect(stores.accounts.has("usr_me")).toBe(false);
      yield* run(
        Effect.gen(function* () {
          const timeline = yield* watch(CONVERSATION);
          yield* until(timeline, (state) => state.loaded);
          yield* drained;
          expect(pendingOf(yield* SubscriptionRef.get(timeline))).toEqual([]);
        }),
      );
      expect(yield* sendsOf(harness)).toEqual([]);
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("deleting the history deletes what was not sent", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          const timeline = yield* openedOffline(harness);
          yield* chat.send(CONVERSATION, "gone with it");
          yield* until(timeline, (state) => state.pending.length === 1);
          yield* chat.deleteLocalHistory();
          yield* goOnline(harness);
          yield* drained;
        }),
      );
      expect(yield* sendsOf(harness)).toEqual([]);
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );

  it.effect("a relay without the channel (404) or the type sends the old way, once", () =>
    Effect.gen(function* () {
      for (const older of [
        (harness: Harness) => Ref.set(harness.syncClosed, true),
        (harness: Harness) => Ref.set(harness.syncUnsupportedTypes, new Set(["chat.send"])),
      ]) {
        const { harness, outboxes, run } = yield* device;
        yield* run(
          Effect.gen(function* () {
            const chat = yield* service;
            const timeline = yield* openedOffline(harness);
            yield* older(harness);
            yield* chat.send(CONVERSATION, "old way");
            yield* until(timeline, (state) => state.pending[0]?.status === "waiting");
            yield* goOnline(harness);
            yield* until(timeline, (state) => state.pending.length === 0);
            yield* drained;
          }),
        );
        expect((yield* sendsOf(harness)).filter((call) => call.startsWith("send:"))).toHaveLength(
          1,
        );
        expect(yield* bodies(harness)).toEqual(["old way"]);
        expect(rowsOf(outboxes)).toEqual([]);
      }
    }),
  );

  it.effect(
    "the old endpoint: a send out may have been sent, keeps its order, and goes again by itself",
    () =>
      Effect.gen(function* () {
        const { harness, outboxes, run } = yield* device;
        // An older relay: everything goes the old way from the start.
        yield* Ref.set(harness.syncClosed, true);
        yield* run(
          Effect.gen(function* () {
            const chat = yield* service;
            const timeline = yield* watch(CONVERSATION);
            yield* until(timeline, (state) => state.loaded);
            yield* drained;
            const gate = yield* Deferred.make<void>();
            yield* Ref.set(harness.sendGate, Option.some(gate));
            yield* Ref.set(harness.failSends, true);
            yield* chat.send(CONVERSATION, "first");
            yield* chat.send(CONVERSATION, "second");
            yield* until(harness.calls, (calls) => calls.some((call) => call.startsWith("send:")));
            // Out on the old endpoint: stored as maybe sent before the request left.
            expect(rowsOf(outboxes).map((it) => [it.body, it.maybeSent])).toEqual([
              ["first", true],
              ["second", false],
            ]);
            yield* Deferred.succeed(gate, undefined);
            yield* until(timeline, (state) => state.pending[0]?.status === "waiting");
            yield* drained;
            // Unanswered: the second waits behind it, and nothing goes until its backoff ends.
            expect((yield* sendsOf(harness)).length).toBe(1);
            yield* Ref.set(harness.failSends, false);
            yield* TestClock.adjust("2 seconds");
            yield* until(timeline, (state) => state.pending.length === 0);
            yield* drained;
          }),
        );
        expect(yield* bodies(harness)).toEqual(["first", "second"]);
        expect(rowsOf(outboxes)).toEqual([]);
      }),
  );

  it.effect("with the channel closed, sends are as before: in memory, failing offline", () =>
    Effect.gen(function* () {
      const outboxes = makeTestChatOutboxFactory();
      const harness = yield* makeHarness({ outbox: outboxes.factory });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        yield* Ref.set(harness.failSends, true);
        yield* chat.send(CONVERSATION, "as before");
        const failed = yield* until(timeline, (state) => state.pending[0]?.status === "failed");
        expect(failed.pending[0]!.queued).toBeUndefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
      expect(outboxes.accounts.size).toBe(0);
    }),
  );

  it.effect("an outbox that stops working keeps messages in memory instead of losing them", () =>
    Effect.gen(function* () {
      const broken: ChatOutboxFactory = {
        open: async (accountId) =>
          makeOutboxHandle({
            accountId,
            persistent: true,
            transact: async () => {
              throw new Error("closed by another tab");
            },
            all: async () => [],
            close: async () => undefined,
          }),
        destroy: async () => undefined,
        memory: memoryChatOutbox,
      };
      const harness = yield* makeHarness({
        sync: "dev",
        store: makeTestChatStoreFactory().factory,
        outbox: broken,
      });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* openedOffline(harness);
        yield* chat.send(CONVERSATION, "kept anyway");
        yield* until(timeline, (state) => pendingOf(state).join() === "kept anyway:waiting");
        yield* goOnline(harness);
        yield* until(timeline, (state) => state.pending.length === 0);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
      expect(yield* bodies(harness)).toEqual(["kept anyway"]);
    }),
  );

  it.effect("an agent's send offline is told not sent and never goes later", () =>
    Effect.gen(function* () {
      const { harness, outboxes, run } = yield* device;
      yield* run(
        Effect.gen(function* () {
          const chat = yield* service;
          yield* openedOffline(harness);
          const outcome = yield* chat.sendForOutcome(CONVERSATION, "from the agent");
          expect(outcome).toMatchObject({ status: "failed", failure: "offline" });
          yield* goOnline(harness);
          yield* drained;
        }),
      );
      expect(yield* sendsOf(harness)).toEqual([]);
      expect(rowsOf(outboxes)).toEqual([]);
    }),
  );
});
