import { describe, expect, it } from "@effect/vitest";
import {
  CHAT_OPERATION_NOT_FOUND,
  type RelayClientSyncRequest,
} from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as RelayChatConversations from "./chatConversations.ts";
import { makeTestChatStoreFactory } from "./fwaiChatStore.ts";
import * as FwaiClientSync from "./fwaiSync/clientSyncService.ts";
import {
  CONVERSATION,
  makeHarness,
  message,
  service,
  until,
  watch,
} from "./testkit/chatConversations.ts";
import { CLIENT_SYNC_DEV_ONLY } from "./testkit/fwaiFeatureStages.ts";

// A person's own chat operations on the clients' message channel (U4b): each runs once however
// often it is resent, a key's operations keep their order, an answer that never comes is "unknown"
// and not a failure, and where the channel does not serve one the old endpoint takes it, never one
// already sent without an answer.

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 40 }));
const drained = Effect.gen(function* () {
  const sync = yield* FwaiClientSync.FwaiClientSync;
  for (let i = 0; i < 3; i++) {
    yield* settle;
    yield* sync.idle;
  }
});
/** Lets the engine's backoff timers run, a second at a time. */
const pass = (seconds: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < seconds; i++) {
      yield* TestClock.adjust("1 second");
      yield* settle;
    }
  });
const callsOf = (harness: Harness) => SubscriptionRef.get(harness.calls);
const ranOf = (harness: Harness, type: string) =>
  Ref.get(harness.ran).pipe(Effect.map((all) => all.filter((it) => it === type).length));
const sentTypes = (harness: Harness) =>
  Ref.get(harness.exchanges).pipe(
    Effect.map((all) =>
      all.flatMap((exchange) =>
        exchange.request.send.map((raw) => (raw as { readonly type: string }).type),
      ),
    ),
  );
const failureOf = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Fiber.await(fiber).pipe(
    Effect.map((exit) =>
      exit._tag === "Failure"
        ? RelayChatConversations.chatFailure(
            exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error,
          )
        : null,
    ),
  );
const loadedChat = Effect.gen(function* () {
  const chat = yield* service;
  yield* until(chat.conversations, (state) => state.loaded);
  yield* drained;
  return chat;
});

describe("chat operations on the message channel", () => {
  it.effect("a mute cancelled at once ends cancelled, even when the mute's answer was lost", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* loadedChat;
        // The relay mutes, and the answer is lost on the way back.
        yield* Ref.set(harness.syncLoseAnswers, 1);
        const mute = yield* chat.setMuted(CONVERSATION, true).pipe(Effect.forkScoped);
        yield* settle;
        const unmute = yield* chat.setMuted(CONVERSATION, false).pipe(Effect.forkScoped);
        yield* drained;
        // The unmute waits for the mute, sent again with its own id until it has an answer.
        expect((yield* Ref.get(harness.own)).muted).toBe(true);
        yield* pass(3);
        yield* drained;
        expect((yield* Fiber.join(mute)).muted).toBe(true);
        expect((yield* Fiber.join(unmute)).muted).toBe(false);
        expect(yield* ranOf(harness, "chat.mute")).toBe(2);
        // A copy of the first request still in the network arrives now: it changes nothing.
        const first = (yield* Ref.get(harness.exchanges)).find((exchange) =>
          exchange.request.send.some(
            (raw) => (raw as { readonly body: { readonly muted?: boolean } }).body.muted === true,
          ),
        )!.request;
        yield* harness.relaySync({ payload: first as RelayClientSyncRequest });
        expect((yield* Ref.get(harness.own)).muted).toBe(false);
        expect(yield* ranOf(harness, "chat.mute")).toBe(2);
        const listed = (yield* SubscriptionRef.get(chat.conversations)).conversations;
        expect(listed.find((it) => it.id === CONVERSATION)?.muted).toBe(false);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("an edit or a recall whose answer was lost is sent again and runs once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        sync: "dev",
        store: makeTestChatStoreFactory().factory,
      });
      yield* Ref.set(harness.messages, [message(1, "usr_me", "first", "m1")]);
      yield* Effect.gen(function* () {
        const chat = yield* loadedChat;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.syncedSeq === 1);

        yield* Ref.set(harness.syncLoseAnswers, 1);
        const edit = yield* chat
          .editMessage(CONVERSATION, 1, "first, edited")
          .pipe(Effect.forkScoped);
        yield* drained;
        yield* pass(3);
        yield* Fiber.join(edit);
        expect(yield* ranOf(harness, "chat.edit")).toBe(1);
        const edited = yield* until(
          timeline,
          (state) => state.messages[0]?.body === "first, edited",
        );
        expect(edited.messages[0]?.revision).toBe(1);

        yield* Ref.set(harness.syncLoseAnswers, 1);
        const recall = yield* chat.deleteMessage(CONVERSATION, 1).pipe(Effect.forkScoped);
        yield* drained;
        yield* pass(3);
        yield* Fiber.join(recall);
        expect(yield* ranOf(harness, "chat.recall")).toBe(1);
        yield* until(timeline, (state) => state.messages[0]?.recalled !== undefined);
        expect(yield* Ref.get(harness.revision)).toBe(2);
        // Neither went to the old endpoints.
        const calls = yield* callsOf(harness);
        expect(calls.filter((call) => call === "edit:1" || call === "delete:1")).toEqual([
          "edit:1",
          "delete:1",
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "hides, clears and reads on the channel, reading the list back in the same request",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ sync: "dev" });
        yield* Ref.set(harness.messages, [
          message(1, "usr_alice", "one", null),
          message(2, "usr_alice", "two", null),
        ]);
        yield* Effect.gen(function* () {
          const chat = yield* loadedChat;
          yield* chat.markRead(CONVERSATION, 2);
          expect(yield* Ref.get(harness.lastRead)).toBe(2);
          // An older read from another device's push never moves it back.
          yield* PubSub.publish(harness.chatChanges, {
            type: "chat-read",
            v: 1,
            conversationId: CONVERSATION,
            lastReadSeq: 1,
          } as never);
          yield* drained;
          const listed = (yield* SubscriptionRef.get(chat.conversations)).conversations;
          expect(listed.find((it) => it.id === CONVERSATION)?.lastReadSeq).toBe(2);

          const before = (yield* Ref.get(harness.exchanges)).length;
          const hidden = yield* chat.setHidden(CONVERSATION, true);
          expect(hidden.hidden).toBe(true);
          const exchange = (yield* Ref.get(harness.exchanges)).at(before)!;
          expect(exchange.request.send.map((raw) => (raw as { type: string }).type)).toEqual([
            "chat.hide",
          ]);
          expect(exchange.request.have.map((item) => item.topic)).toEqual(["chat.conversations"]);
          const shown = yield* chat.setHidden(CONVERSATION, false);
          expect(shown.hidden === true).toBe(false);

          const cleared = yield* chat.clearConversation(CONVERSATION);
          expect(cleared.readableFrom).toBe(3);
          expect(cleared.hidden).toBe(true);

          const calls = yield* callsOf(harness);
          expect(calls).not.toContain("get:c1");
          expect(yield* sentTypes(harness)).toEqual(
            expect.arrayContaining(["chat.hide", "chat.clear", "chat.read"]),
          );
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect(
    "says there is no network without sending, and an answer that never came is unknown",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ sync: "dev" });
        yield* Effect.gen(function* () {
          const chat = yield* loadedChat;
          yield* Ref.set(harness.online, false);
          const offline = yield* chat.setMuted(CONVERSATION, true).pipe(Effect.forkScoped);
          expect(yield* failureOf(offline)).toBe("no_network");
          expect(yield* sentTypes(harness)).toEqual([]);
          yield* Ref.set(harness.online, true);

          yield* Ref.set(harness.syncHoldOperations, true);
          const held = yield* chat.setMuted(CONVERSATION, true).pipe(Effect.forkScoped);
          yield* drained;
          yield* pass(61);
          expect(yield* failureOf(held)).toBe("unknown");
          yield* drained;
          // Closed past its ttl: it never runs, however late a copy arrives.
          expect(yield* ranOf(harness, "chat.mute")).toBe(0);
          expect((yield* Ref.get(harness.own)).muted).toBe(false);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("fails a refusal as the old endpoint does", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "theirs", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* loadedChat;
        yield* Ref.set(
          harness.syncRefusals,
          new Map([
            ["chat.edit", "too_late"],
            ["chat.mute", CHAT_OPERATION_NOT_FOUND],
          ]),
        );
        const edit = yield* chat.editMessage(CONVERSATION, 1, "mine now").pipe(Effect.forkScoped);
        expect(yield* failureOf(edit)).toBe("too_late");
        const mute = yield* chat.setMuted(CONVERSATION, true).pipe(Effect.forkScoped);
        expect(yield* failureOf(mute)).toBe("not_found");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "goes the old way where the channel is closed, missing or does not serve the type",
    () =>
      Effect.gen(function* () {
        for (const setup of ["prod", "not_found", "unsupported"] as const) {
          const harness = yield* makeHarness(
            setup === "prod" ? { sync: "prod", syncStages: CLIENT_SYNC_DEV_ONLY } : { sync: "dev" },
          );
          if (setup === "not_found") yield* Ref.set(harness.syncClosed, true);
          if (setup === "unsupported") {
            yield* Ref.set(harness.syncUnsupportedTypes, new Set(["chat.mute", "chat.hide"]));
          }
          yield* Effect.gen(function* () {
            const chat = yield* loadedChat;
            expect((yield* chat.setMuted(CONVERSATION, true)).muted).toBe(true);
            expect((yield* chat.setHidden(CONVERSATION, true)).hidden).toBe(true);
            const calls = yield* callsOf(harness);
            expect({
              setup,
              calls: calls.filter((c) => c.startsWith("muted:") || c.startsWith("hidden:")),
            }).toEqual({
              setup,
              calls: ["muted:true", "hidden:true"],
            });
            expect(yield* ranOf(harness, "chat.mute")).toBe(0);
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }
      }),
  );

  it.effect("never hands one sent without an answer to the old endpoint", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Effect.gen(function* () {
        const chat = yield* loadedChat;
        yield* Ref.set(harness.syncHoldOperations, true);
        const mute = yield* chat.setMuted(CONVERSATION, true).pipe(Effect.forkScoped);
        yield* drained;
        // The relay is rolled back to one without the type before the resend.
        yield* Ref.set(harness.syncHoldOperations, false);
        yield* Ref.set(harness.syncUnsupportedTypes, new Set(["chat.mute"]));
        yield* pass(3);
        expect(yield* failureOf(mute)).toBe("unknown");
        const calls = yield* callsOf(harness);
        expect(calls.filter((call) => call.startsWith("muted:"))).toEqual([]);
        // What the old way reads instead shows what happened.
        expect(calls).toContain("list");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reports delivery on the channel only once the store holds what it reports", () =>
    Effect.gen(function* () {
      for (const persistent of [false, true]) {
        const harness = yield* makeHarness({
          sync: "dev",
          ...(persistent ? { store: makeTestChatStoreFactory().factory } : {}),
        });
        yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
        yield* Effect.gen(function* () {
          yield* loadedChat;
          yield* drained;
          expect({ persistent, sent: yield* ranOf(harness, "chat.delivered") }).toEqual({
            persistent,
            sent: persistent ? 1 : 0,
          });
          if (persistent) {
            expect((yield* Ref.get(harness.delivered)).get(CONVERSATION)).toBe(1);
            // Recorded as acknowledged: a later pass reports nothing again.
            yield* PubSub.publish(harness.chatChanges, {
              type: "catch-up",
              reason: "woke",
              socketOpen: true,
            });
            yield* drained;
            expect(yield* ranOf(harness, "chat.delivered")).toBe(1);
          }
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }
    }),
  );
});
