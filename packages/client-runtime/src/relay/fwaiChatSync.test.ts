import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  RelayClientSyncClosedError,
  RelayClientSyncConflictError,
} from "@t3tools/contracts/fwai/relayApi";

import * as FwaiClientSync from "./fwaiSync/clientSyncService.ts";
import * as FwaiChatRelay from "./fwaiChatRelay.ts";
import { makeTestChatStoreFactory } from "./fwaiChatStore.ts";
import {
  CONVERSATION,
  contactOf,
  groupSummary,
  makeHarness,
  message,
  service,
  summary,
  until,
  watch,
} from "./testkit/chatConversations.ts";
import { CLIENT_SYNC_DEV_ONLY } from "./testkit/fwaiFeatureStages.ts";

// Chat's reads on the clients' message channel: what the device asks for and how often, what
// it applies when pushes and reads cross, and that it reads the old way where the channel is not.

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 40 }));
const callsOf = (harness: Harness) => SubscriptionRef.get(harness.calls);
const syncCalls = (calls: ReadonlyArray<string>) =>
  calls.filter((call) => call.startsWith("sync:"));
/** Calls to the old read endpoints. */
const oldReads = (calls: ReadonlyArray<string>) =>
  calls.filter(
    (call) =>
      call === "list" ||
      call === "contacts" ||
      call === "blocks" ||
      call === "invitations" ||
      call.startsWith("messages:") ||
      call.startsWith("group-invitations:"),
  );
const drained = Effect.gen(function* () {
  const sync = yield* FwaiClientSync.FwaiClientSync;
  for (let i = 0; i < 3; i++) {
    yield* settle;
    yield* sync.idle;
  }
});
const clearCalls = (harness: Harness) => SubscriptionRef.set(harness.calls, []);
/** What the share push channel does when the app comes back with its socket open. */
const foreground = (harness: Harness) =>
  Effect.gen(function* () {
    const sync = yield* FwaiClientSync.FwaiClientSync;
    yield* PubSub.publish(harness.chatChanges, {
      type: "catch-up",
      reason: "woke",
      socketOpen: true,
    });
    yield* sync.wake("foreground");
  });
/** Every topic item one request asked for. */
const askedIn = (harness: Harness, index: number) =>
  Ref.get(harness.exchanges).pipe(
    Effect.map((all) => all.at(index)!.request.have.map((item) => `${item.topic}/${item.key}`)),
  );

describe("chat on the message channel", () => {
  it.effect("reads the lists first, then each conversation, without the old endpoints", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        const timeline = yield* watch(CONVERSATION);
        const shown = yield* until(timeline, (state) => state.loaded && state.syncedSeq === 1);
        expect(shown.messages.map((m) => m.body)).toEqual(["hi"]);
        yield* drained;
        const calls = yield* callsOf(harness);
        expect(oldReads(calls)).toEqual([]);
        expect(syncCalls(calls)[0]).toBe("sync:chat.conversations,chat.contacts,chat.invitations");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a foreground with nothing new asks for each topic once, in one request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        sync: "dev",
        store: makeTestChatStoreFactory().factory,
      });
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
      yield* Ref.set(harness.groups, [groupSummary("member")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        yield* clearCalls(harness);
        const before = (yield* Ref.get(harness.exchanges)).length;

        yield* foreground(harness);
        yield* drained;
        const calls = yield* callsOf(harness);
        expect(oldReads(calls)).toEqual([]);
        expect(syncCalls(calls)).toHaveLength(1);
        const asked = yield* askedIn(harness, before);
        expect(new Set(asked).size).toBe(asked.length);
        expect(asked).toEqual([
          "chat.conversations/",
          "chat.contacts/",
          "chat.invitations/",
          `chat.messages/${CONVERSATION}`,
          "chat.messages/g1",
        ]);
        // Nothing changed: the relay answers nothing back.
        const exchange = (yield* Ref.get(harness.exchanges)).at(-1)!;
        expect(exchange.response.receive).toEqual([]);
        // The push channel reconnecting before that read started adds no other.
        yield* clearCalls(harness);
        const sync = yield* FwaiClientSync.FwaiClientSync;
        yield* sync.wake("foreground");
        yield* sync.pushConnected;
        yield* drained;
        expect(syncCalls(yield* callsOf(harness))).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("misses nothing that changes while a read is out or around the push connecting", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        sync: "dev",
        store: makeTestChatStoreFactory().factory,
      });
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "one", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const sync = yield* FwaiClientSync.FwaiClientSync;
        yield* until(chat.conversations, (state) => state.loaded);
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        yield* drained;

        // A read goes out and is held after the relay read it.
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.syncGate, Option.some(gate));
        yield* sync.wake("foreground");
        yield* until(harness.calls, (calls) => syncCalls(calls).length > 0);
        // Meanwhile: a message is pushed whole, and the push channel connects after the read
        // started, during which another message lands with its push lost.
        const two = message(2, "usr_alice", "two", null);
        yield* Ref.update(harness.messages, (all) => [...all, two]);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-message",
          v: 1,
          conversationId: CONVERSATION,
          messages: [two],
          lastMessage: null,
          updatedAt: two.createdAt,
          revision: 0,
        });
        yield* sync.pushConnected;
        yield* Ref.update(harness.messages, (all) => [
          ...all,
          message(3, "usr_alice", "three", null),
        ]);
        yield* Deferred.succeed(gate, undefined);
        const shown = yield* until(timeline, (state) => state.syncedSeq === 3);
        expect(shown.messages.map((m) => m.body)).toEqual(["one", "two", "three"]);
        yield* drained;
        expect(oldReads(yield* callsOf(harness))).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("an old push after a read is not applied, and a lost one is caught up later", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.contactIds, ["usr_alice", "usr_bob"]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const sync = yield* FwaiClientSync.FwaiClientSync;
        yield* until(chat.contacts, (state) => state.contacts.length === 2);
        yield* drained;
        // Pushed before the read but arriving after it: an older event seq.
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-contacts",
          v: 1,
          eventSeq: 1,
          contacts: [contactOf("usr_alice")],
        });
        yield* drained;
        expect((yield* SubscriptionRef.get(chat.contacts)).contacts).toHaveLength(2);
        // A new contact whose push is lost shows after the next wake.
        yield* Ref.set(harness.contactIds, ["usr_alice", "usr_bob", "usr_carol"]);
        yield* sync.wake("foreground");
        const caught = yield* until(chat.contacts, (state) => state.contacts.length === 3);
        expect(caught.contacts.map((c) => c.userId)).toEqual(["usr_alice", "usr_bob", "usr_carol"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("the conversation list still applies while messages keep coming", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "one", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const sync = yield* FwaiClientSync.FwaiClientSync;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        // A new group is listed. The read that brings it crosses a message push, and the read
        // again it causes is held: the list must apply from the crossed read itself.
        yield* Ref.set(harness.groups, [groupSummary("member")]);
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.syncGate, Option.some(gate));
        const sent = syncCalls(yield* callsOf(harness)).length;
        yield* sync.wake("foreground");
        yield* until(harness.calls, (calls) => syncCalls(calls).length > sent);
        const next = message(2, "usr_alice", "two", null);
        yield* Ref.update(harness.messages, (all) => [...all, next]);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-message",
          v: 1,
          conversationId: CONVERSATION,
          messages: [next],
          lastMessage: null,
          updatedAt: next.createdAt,
          revision: 0,
        });
        yield* settle;
        yield* Deferred.succeed(gate, undefined);
        yield* Ref.set(harness.syncGate, Option.some(yield* Deferred.make<void>()));
        yield* settle;
        const listed = yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.id === "g1"),
        );
        expect(listed.conversations.map((it) => it.id).sort()).toEqual([CONVERSATION, "g1"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a conversation that is gone leaves the list but keeps its history here", () =>
    Effect.gen(function* () {
      const store = makeTestChatStoreFactory().factory;
      const harness = yield* makeHarness({ sync: "dev", store });
      yield* Ref.set(harness.messages, [
        message(1, "usr_alice", "kept", null),
        message(2, "usr_me", "mine", "c-2"),
      ]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const sync = yield* FwaiClientSync.FwaiClientSync;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        yield* Ref.set(harness.syncGone, new Set([CONVERSATION]));
        yield* sync.wake("foreground");
        yield* until(
          chat.conversations,
          (state) => !state.conversations.some((it) => it.id === CONVERSATION),
        );
        const opened = yield* Effect.promise(() => store.open("usr_me"));
        const held = yield* Effect.promise(() => opened.range(CONVERSATION, { limit: 50 }));
        expect(held.messages.map((m) => m.body)).toEqual(["kept", "mine"]);
        const timeline = yield* watch(CONVERSATION);
        const shown = yield* until(timeline, (state) => state.loaded);
        expect(shown.messages.map((m) => m.body)).toEqual(["kept", "mine"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reports delivery only from a store that keeps history", () =>
    Effect.gen(function* () {
      for (const persistent of [false, true]) {
        const harness = yield* makeHarness({
          sync: "dev",
          ...(persistent ? { store: makeTestChatStoreFactory().factory } : {}),
        });
        yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
        yield* Effect.gen(function* () {
          const chat = yield* service;
          yield* until(chat.conversations, (state) => state.loaded);
          yield* drained;
          const reported = (yield* callsOf(harness)).filter((c) => c.startsWith("delivered:"));
          expect(reported.length > 0).toBe(persistent);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }
    }),
  );

  it.effect("reads the old way when the switch is closed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "prod", syncStages: CLIENT_SYNC_DEV_ONLY });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        const calls = yield* callsOf(harness);
        expect(syncCalls(calls)).toEqual([]);
        expect(calls).toContain("list");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reads the old way when the relay has no channel (404)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.syncClosed, true);
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const listed = yield* until(chat.conversations, (state) => state.loaded);
        expect(listed.conversations.map((it) => it.id)).toEqual([CONVERSATION]);
        yield* drained;
        const calls = yield* callsOf(harness);
        expect(syncCalls(calls).length).toBeGreaterThan(0);
        expect(calls).toContain("list");
        expect(calls).toContain("contacts");
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.syncedSeq === 1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reads only an unsupported topic the old way", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.syncUnsupported, new Set(["chat.contacts"]));
      yield* Ref.set(harness.contactIds, ["usr_alice"]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* until(chat.contacts, (state) => state.contacts.length === 1);
        yield* drained;
        const calls = yield* callsOf(harness);
        expect(calls).toContain("contacts");
        expect(calls).not.toContain("list");
        expect(calls).not.toContain("invitations");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a summary unknown to the list arrives with its messages", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.listAnswer, Option.some(summary(0, 0)));
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        expect(oldReads(yield* callsOf(harness))).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reads the AI permission cards the old way at once when the channel read fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        const none = { requests: [], silenced: [], pausedBotIds: [] };
        expect(yield* chat.botPermissionRequests).toEqual(none);
        expect(yield* callsOf(harness)).not.toContain("bot-permissions");

        // The test clock never ends the wait: only falling back at once answers.
        yield* Ref.set(harness.syncFailing, true);
        expect(yield* chat.botPermissionRequests).toEqual(none);
        expect(yield* callsOf(harness)).toContain("bot-permissions");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("tells the relay's closed and wrong-account answers from a failure", () =>
    Effect.gen(function* () {
      const answer = (error: RelayClientSyncClosedError | RelayClientSyncConflictError) =>
        FwaiChatRelay.syncClientMessages({ account: "usr_me", send: [], have: [] }).call(
          { syncClientMessages: () => Effect.fail(error) } as never,
          { authorization: "DPoP t", dpop: "p" },
        );
      expect(yield* answer(new RelayClientSyncClosedError({}))).toBe("closed");
      expect(yield* answer(new RelayClientSyncConflictError({ reason: "account_mismatch" }))).toBe(
        "account_mismatch",
      );
    }),
  );

  it.effect("after an account switch follows the new account's chat and none of the old", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const sync = yield* FwaiClientSync.FwaiClientSync;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        const before = (yield* Ref.get(harness.exchanges)).length;
        // What the share push channel does on a sign-in change.
        yield* Ref.set(harness.account, "usr_other");
        yield* SubscriptionRef.update(harness.preferences, (state) => ({
          ...state,
          accountId: "usr_other",
        }));
        yield* sync.syncAccount;
        yield* PubSub.publish(harness.chatChanges, {
          type: "catch-up",
          reason: "opened",
          socketOpen: true,
        });
        const listed = yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.id === "c-other"),
        );
        expect(listed.conversations.map((it) => it.id)).toEqual(["c-other"]);
        yield* drained;
        const after = (yield* Ref.get(harness.exchanges)).slice(before);
        expect(after.length).toBeGreaterThan(0);
        for (const exchange of after) {
          expect(exchange.request.account).toBe("usr_other");
          expect(exchange.request.have.map((item) => item.key)).not.toContain(CONVERSATION);
        }
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
