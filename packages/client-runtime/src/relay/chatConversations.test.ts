import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChatConversations from "./chatConversations.ts";

import {
  CONVERSATION,
  T0,
  summary,
  message,
  groupSummary,
  invitation,
  makeHarness,
  bot,
  service,
  until,
  watch,
} from "./testkit/chatConversations.ts";

describe("RelayChatConversations", () => {
  it.effect("loads conversations once messages are on, and not before", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ enabled: false });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* PubSub.publish(harness.chatChanges, {
          type: "catch-up",
          reason: "opened",
          socketOpen: true,
        });
        yield* Effect.yieldNow;
        expect((yield* SubscriptionRef.get(chat.conversations)).loaded).toBe(false);
        expect(yield* SubscriptionRef.get(harness.calls)).toEqual([]);

        yield* SubscriptionRef.update(harness.preferences, (it) => ({ ...it, enabled: true }));
        const loaded = yield* until(chat.conversations, (state) => state.loaded);
        expect(loaded.conversations.map((it) => it.id)).toEqual([CONVERSATION]);
        yield* until(chat.contacts, (state) => state.loaded);
        expect(yield* SubscriptionRef.get(harness.calls)).toEqual(
          expect.arrayContaining(["list", "contacts", "blocks"]),
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("pulls only what came after the synced seq when a hint arrives", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "hi", null)]);
      yield* Effect.gen(function* () {
        const timeline = yield* watch(CONVERSATION);
        const first = yield* until(timeline, (state) => state.loaded);
        expect(first.messages.map((it) => it.body)).toEqual(["hi"]);
        expect(first.syncedSeq).toBe(1);

        yield* harness.receive("are you there?");
        const next = yield* until(timeline, (state) => state.syncedSeq === 2);
        expect(next.messages.map((it) => it.body)).toEqual(["hi", "are you there?"]);
        expect(yield* SubscriptionRef.get(harness.calls)).toContain(
          `messages:${JSON.stringify({ after: 1, limit: 200 })}`,
        );
        const chat = yield* service;
        const list = yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.seq === 2),
        );
        expect(list.conversations[0]).toMatchObject({ seq: 2, unreadCount: 2, lastReadSeq: 0 });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("shows a send at once, keeps a failed one and retries it with the same id", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);

        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.sendGate, Option.some(gate));
        yield* Ref.set(harness.failSends, true);
        const sending = yield* chat.send(CONVERSATION, "hello").pipe(Effect.forkScoped);
        const optimistic = yield* until(timeline, (state) => state.pending.length === 1);
        expect(optimistic.pending[0]).toMatchObject({ body: "hello", status: "sending" });

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(sending);
        const failedState = yield* timelineState(chat);
        expect(failedState.pending[0]).toMatchObject({ status: "failed", failure: "failed" });
        const clientMessageId = failedState.pending[0]!.clientMessageId;

        yield* Ref.set(harness.sendGate, Option.none());
        yield* Ref.set(harness.failSends, false);
        yield* chat.retry(CONVERSATION, clientMessageId);
        const sent = yield* until(timeline, (state) => state.messages.length === 1);
        expect(sent.pending).toEqual([]);
        expect(sent.messages[0]).toMatchObject({ body: "hello", clientMessageId, seq: 1 });
        expect(
          (yield* SubscriptionRef.get(harness.calls)).filter((call) => call.startsWith("send:")),
        ).toEqual([`send:${clientMessageId}`, `send:${clientMessageId}`]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("drops a pending send when a pull brings the message first", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.sendGate, Option.some(gate));
        const sending = yield* chat.send(CONVERSATION, "hello").pipe(Effect.forkScoped);
        const pending = (yield* until(timeline, (state) => state.pending.length === 1)).pending[0]!;
        // The relay stored it and hinted before this device heard back.
        yield* Ref.set(harness.messages, [message(1, "usr_me", "hello", pending.clientMessageId)]);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-changed",
          conversationId: CONVERSATION,
          seq: 1,
        });
        const pulled = yield* until(timeline, (state) => state.messages.length === 1);
        expect(pulled.pending).toEqual([]);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(sending);
        expect((yield* timelineState(chat)).messages).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("marks read on the relay and clears the unread count at once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [
        message(1, "usr_alice", "a", null),
        message(2, "usr_alice", "b", null),
      ]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* chat.markRead(CONVERSATION, 2);
        const state = yield* SubscriptionRef.get(chat.conversations);
        expect(state.conversations[0]).toMatchObject({ lastReadSeq: 2, unreadCount: 0 });
        expect(yield* Ref.get(harness.lastRead)).toBe(2);
        // Reading again is a no-op.
        yield* chat.markRead(CONVERSATION, 2);
        expect(
          (yield* SubscriptionRef.get(harness.calls)).filter((call) => call === "read:2"),
        ).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("skips a wake-up catch-up while the push channel stayed open", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.contacts, (state) => state.loaded);
        yield* until(chat.invitations, (state) => state.loaded);
        yield* SubscriptionRef.set(harness.calls, []);
        yield* PubSub.publish(harness.chatChanges, {
          type: "catch-up",
          reason: "woke",
          socketOpen: true,
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(yield* SubscriptionRef.get(harness.calls)).toEqual([]);

        yield* PubSub.publish(harness.chatChanges, {
          type: "catch-up",
          reason: "woke",
          socketOpen: false,
        });
        yield* until(harness.calls, (calls) => calls.includes("list"));
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("RelayChatConversations after review", () => {
  it.effect("clears at once and drops answers for the previous account when it changes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        // A read for usr_me is in flight when the account changes.
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.listGate, Option.some(gate));
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
        yield* until(harness.calls, (calls) => calls.filter((c) => c === "list").length === 2);
        yield* Ref.set(harness.account, "usr_other");
        // RelayChat shows the new account's switch, as its cached value says.
        yield* SubscriptionRef.update(harness.preferences, (it) => ({
          ...it,
          accountId: "usr_other",
        }));
        const cleared = yield* until(chat.conversations, (state) => !state.loaded);
        expect(cleared.conversations).toEqual([]);
        yield* Ref.set(harness.listGate, Option.none());
        yield* Deferred.succeed(gate, undefined);
        const next = yield* until(chat.conversations, (state) => state.loaded);
        expect(next.conversations.map((it) => it.id)).toEqual(["c-other"]);
        // The late answer for usr_me never shows.
        yield* Effect.yieldNow;
        expect(
          (yield* SubscriptionRef.get(chat.conversations)).conversations.map((it) => it.id),
        ).toEqual(["c-other"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("clears conversations, contacts and timelines when messages are turned off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "secret", null)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        yield* until(chat.contacts, (state) => state.loaded);
        yield* until(chat.conversations, (state) => state.loaded);
        yield* SubscriptionRef.update(harness.preferences, (it) => ({ ...it, enabled: false }));
        yield* until(
          chat.conversations,
          (state) => !state.loaded && state.conversations.length === 0,
        );
        expect((yield* SubscriptionRef.get(chat.contacts)).loaded).toBe(false);
        expect((yield* until(timeline, (state) => !state.loaded)).messages).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("catches up once the network is back", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ online: false });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* Effect.yieldNow;
        expect((yield* SubscriptionRef.get(chat.conversations)).loaded).toBe(false);
        expect(yield* SubscriptionRef.get(harness.calls)).toEqual([]);
        yield* Ref.set(harness.online, true);
        yield* PubSub.publish(harness.connectivityChanges, "online");
        yield* until(chat.conversations, (state) => state.loaded);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("tries a failed first read again instead of forgetting it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.failLists, 1);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const failedState = yield* until(
          chat.conversations,
          (state) => state.error._tag === "Some",
        );
        expect(failedState.loaded).toBe(false);
        // Any later wake-up, here the network coming back, reads it again.
        yield* PubSub.publish(harness.connectivityChanges, "online");
        yield* until(chat.conversations, (state) => state.loaded);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("sends messages typed in a row in that order", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.sendGate, Option.some(gate));
        const first = yield* chat.send(CONVERSATION, "one").pipe(Effect.forkScoped);
        yield* until(timeline, (state) => state.pending.length === 1);
        const second = yield* chat.send(CONVERSATION, "two").pipe(Effect.forkScoped);
        yield* until(timeline, (state) => state.pending.length === 2);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect((yield* Ref.get(harness.messages)).map((it) => it.body)).toEqual(["one", "two"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("shows a sent message as the list preview and counts failed sends", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        yield* chat.send(CONVERSATION, "hello there");
        const list = yield* SubscriptionRef.get(chat.conversations);
        expect(list.conversations[0]?.lastMessage).toMatchObject({ text: "hello there", seq: 1 });
        yield* Ref.set(harness.failSends, true);
        yield* chat.send(CONVERSATION, "lost");
        expect((yield* SubscriptionRef.get(chat.conversations)).unsent.get(CONVERSATION)).toBe(1);
        const failedItem = (yield* timelineState(chat)).pending[0]!;
        yield* chat.discard(CONVERSATION, failedItem.clientMessageId);
        expect((yield* SubscriptionRef.get(chat.conversations)).unsent.has(CONVERSATION)).toBe(
          false,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("RelayChatConversations groups", () => {
  it.effect("lists received invitations, re-reads them on a hint, and joins or ignores", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.received, [invitation("inv-1", "usr_me")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const first = yield* until(chat.invitations, (state) => state.loaded);
        expect(first.invitations.map((it) => it.id)).toEqual(["inv-1"]);

        yield* Ref.update(harness.received, (all) => [...all, invitation("inv-2", "usr_me")]);
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
        yield* until(chat.invitations, (state) => state.invitations.length === 2);

        const joined = yield* chat.acceptInvitation("inv-1");
        expect(joined.id).toBe("g-joined");
        expect(
          (yield* SubscriptionRef.get(chat.invitations)).invitations.map((it) => it.id),
        ).toEqual(["inv-2"]);
        expect(
          (yield* SubscriptionRef.get(chat.conversations)).conversations.map((it) => it.id),
        ).toContain("g-joined");

        yield* chat.declineInvitation("inv-2");
        expect((yield* SubscriptionRef.get(chat.invitations)).invitations).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reads links only for managers and remembers people who never used fwai", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("member")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.id === "g1"),
        );
        const latest = yield* SubscriptionRef.make(RelayChatConversations.EMPTY_CHAT_GROUP_STATE);
        yield* chat.group("g1").pipe(
          Stream.runForEach((state) => SubscriptionRef.set(latest, state)),
          Effect.forkScoped,
        );
        yield* until(latest, (state) => state.loaded);
        const calls = yield* SubscriptionRef.get(harness.calls);
        expect(calls).toContain("group-invitations:g1");
        expect(calls).not.toContain("group-links:g1");

        const results = yield* chat.inviteContacts("g1", ["usr_bob", "usr_new"]);
        expect(results.map((it) => it.outcome)).toEqual(["invited", "unknown_account"]);
        const group = yield* until(latest, (state) => state.invitations.length === 1);
        expect(group.invitations[0]?.inviteeUserId).toBe("usr_bob");
        expect([...(yield* SubscriptionRef.get(chat.contacts)).unknownAccounts]).toEqual([
          "usr_new",
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reads a group's AIs with its details and keeps them when that read fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("owner")]);
      yield* Ref.set(harness.bots, {
        bots: [bot("b1"), bot("b2", "paused")],
        deliveries: [
          {
            id: "d1",
            botId: "b1",
            chainId: "chain-1",
            hop: 1,
            triggerSeq: 2,
            rootUserId: "usr_me",
            state: "running",
            createdAt: T0,
            updatedAt: T0,
          },
        ],
        schedules: [],
      });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.id === "g1"),
        );
        const latest = yield* SubscriptionRef.make(RelayChatConversations.EMPTY_CHAT_GROUP_STATE);
        yield* chat.group("g1").pipe(
          Stream.runForEach((state) => SubscriptionRef.set(latest, state)),
          Effect.forkScoped,
        );
        const loaded = yield* until(latest, (state) => state.loaded);
        expect(loaded.bots.map((it) => [it.name, it.status])).toEqual([
          ["Reviewer", "active"],
          ["Builder", "paused"],
        ]);
        expect(loaded.deliveries.map((it) => it.state)).toEqual(["running"]);

        // The owner pauses one: the relay's answer replaces the list at once.
        yield* chat.updateBot("g1", "b1", { paused: true });
        const paused = yield* until(latest, (state) => state.bots[0]?.status === "paused");
        expect(paused.bots[0]?.status).toBe("paused");
        expect(yield* SubscriptionRef.get(harness.calls)).toContain(
          `update-bot:b1:${JSON.stringify({ paused: true })}`,
        );

        yield* chat.stopBotChain("g1", "chain-1");
        yield* until(latest, (state) => state.deliveries.length === 0);

        // fwai: an admin's cap on the group's AIs reads as the relay answered it.
        expect(loaded.botCap).toBeNull();
        yield* chat.setBotCap("g1", ["chat.messages.send"]);
        const capped = yield* until(latest, (state) => state.botCap !== null);
        expect(capped.botCap).toEqual(["chat.messages.send"]);

        // A failed AI read later leaves the AIs shown, while invitations still refresh.
        yield* Ref.set(harness.failBots, true);
        yield* Ref.set(harness.sent, [invitation("inv-1", "usr_bob")]);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-changed",
          conversationId: "g1",
          seq: 3,
        });
        const kept = yield* until(latest, (state) => state.invitations.length === 1);
        expect(kept.bots.map((it) => it.id)).toEqual(["b1", "b2"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("tells the sender which mentioned AIs did not run, and nothing for queued ones", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.botMentions, [
        { botId: "b1", outcome: "queued" },
        { botId: "b2", outcome: "paused" },
        { botId: "b3", outcome: "unavailable" },
      ]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        yield* chat.send(CONVERSATION, "@Reviewer @Builder @Docs look", [
          { kind: "bot", id: "b1" },
          { kind: "bot", id: "b2" },
          { kind: "bot", id: "b3" },
        ]);
        const sent = yield* until(timeline, (state) => state.botMentionNotices.length > 0);
        const seq = sent.messages.at(-1)!.seq;
        expect(sent.botMentionNotices).toEqual([
          { botId: "b2", outcome: "paused", seq },
          { botId: "b3", outcome: "unavailable", seq },
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reads the group's AI work at once after a send that woke one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("owner")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.id === "g1"),
        );
        const latest = yield* SubscriptionRef.make(RelayChatConversations.EMPTY_CHAT_GROUP_STATE);
        yield* chat.group("g1").pipe(
          Stream.runForEach((state) => SubscriptionRef.set(latest, state)),
          Effect.forkScoped,
        );
        yield* until(latest, (state) => state.loaded);
        // The relay queues a delivery for the mentioned AI as it stores the message.
        yield* Ref.set(harness.botMentions, [{ botId: "b1", outcome: "queued" }]);
        yield* Ref.set(harness.bots, {
          bots: [bot("b1")],
          deliveries: [
            {
              id: "d1",
              botId: "b1",
              chainId: "chain-1",
              hop: 1,
              triggerSeq: 1,
              rootUserId: "usr_me",
              state: "queued",
              createdAt: T0,
              updatedAt: T0,
            },
          ],
          schedules: [],
        });
        yield* chat.send("g1", "@Reviewer look", [{ kind: "bot", id: "b1" }]);
        const woken = yield* until(latest, (state) => state.deliveries.length === 1);
        expect(woken.deliveries[0]?.id).toBe("d1");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("shows a group as left at once after leaving", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("admin")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) =>
          state.conversations.some((it) => it.id === "g1"),
        );
        expect(
          RelayChatConversations.chatCanManage(
            (yield* SubscriptionRef.get(chat.conversations)).conversations.find(
              (it) => it.id === "g1",
            )!,
            "usr_me",
            "chat.links.manage",
          ),
        ).toBe(true);
        const left = yield* chat.leaveGroup("g1");
        expect(left.state).toBe("left");
        const listed = (yield* SubscriptionRef.get(chat.conversations)).conversations.find(
          (it) => it.id === "g1",
        )!;
        expect(listed).toMatchObject({ state: "left", readonlyReason: "left" });
        expect(RelayChatConversations.chatCanManage(listed, "usr_me", "chat.links.manage")).toBe(
          false,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("RelayChatConversations edits and recalls", () => {
  it.effect("applies changes from another device by revision, not by reloading", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [
        message(1, "usr_alice", "helo", null),
        message(2, "usr_alice", "secret", null),
      ]);
      yield* Effect.gen(function* () {
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);

        yield* harness.changeRemotely(1, "hello");
        yield* harness.changeRemotely(2, null);
        const next = yield* until(timeline, (state) => state.syncedRevision === 2);
        expect(
          next.messages.map((it) => [it.body, it.editedAt !== undefined, it.recalled?.userId]),
        ).toEqual([
          ["hello", true, undefined],
          ["", false, "usr_alice"],
        ]);
        const calls = yield* SubscriptionRef.get(harness.calls);
        expect(calls.filter((call) => call.includes("changedAfter"))[0]).toBe(
          `messages:${JSON.stringify({ changedAfter: 0, limit: 200 })}`,
        );
        // No full reload: the newest page was read once, when the conversation opened.
        expect(
          calls.filter((call) => call === `messages:${JSON.stringify({ limit: 50 })}`),
        ).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("starts from revision 0 and reads every change since, not the page's revision", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [message(1, "usr_me", "a", "c-1")]);
      yield* harness.changeRemotely(1, "b");
      yield* Effect.gen(function* () {
        const timeline = yield* watch(CONVERSATION);
        const first = yield* until(timeline, (state) => state.syncedRevision === 1);
        expect(first.messages[0]?.body).toBe("b");
        expect(yield* SubscriptionRef.get(harness.calls)).toContain(
          `messages:${JSON.stringify({ changedAfter: 0, limit: 200 })}`,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("shows its own edit and recall at once and keeps an older copy from winning", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [
        message(1, "usr_me", "draft", "c-1"),
        message(2, "usr_me", "oops", "c-2"),
      ]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        yield* chat.editMessage(CONVERSATION, 1, "final");
        yield* chat.deleteMessage(CONVERSATION, 2);
        const after = yield* until(timeline, (state) => state.messages[1]?.recalled !== undefined);
        expect(after.messages.map((it) => it.body)).toEqual(["final", ""]);
        const settled = yield* until(timeline, (state) => state.syncedRevision === 2);
        expect(settled.messages.map((it) => it.revision)).toEqual([1, 2]);
        expect(yield* SubscriptionRef.get(harness.calls)).toEqual(
          expect.arrayContaining(["edit:1", "delete:2"]),
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("RelayChatConversations edits and recalls, after review", () => {
  it.effect("catches up on many changes page by page instead of reloading the newest page", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [
        message(1, "usr_alice", "a", null),
        message(2, "usr_alice", "b", null),
      ]);
      yield* Effect.gen(function* () {
        const timeline = yield* watch(CONVERSATION);
        yield* until(timeline, (state) => state.loaded);
        for (let index = 0; index < 400; index++) yield* harness.change(1, `a${index}`);
        yield* harness.changeRemotely(2, "b, edited");
        const next = yield* until(timeline, (state) => state.syncedRevision === 401);
        expect(next.messages.map((it) => it.body)).toEqual(["a399", "b, edited"]);
        const calls = yield* SubscriptionRef.get(harness.calls);
        expect(calls.filter((call) => call.includes("changedAfter")).length).toBeGreaterThan(0);
        expect(
          calls.filter((call) => call === `messages:${JSON.stringify({ limit: 50 })}`),
        ).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("R135: re-reads the group's AI work after its own recall", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.messages, [message(1, "usr_me", "@A go", "c-1")]);
      yield* Ref.set(harness.groups, [groupSummary("member")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const reads = (calls: ReadonlyArray<string>) =>
          calls.filter((call) => call === "group-invitations:g1").length;
        yield* chat.group("g1").pipe(Stream.runDrain, Effect.forkScoped);
        const timeline = yield* watch("g1");
        yield* until(timeline, (state) => state.loaded);
        const before = reads(yield* until(harness.calls, (calls) => reads(calls) > 0));
        yield* chat.deleteMessage("g1", 1);
        yield* until(harness.calls, (calls) => reads(calls) > before);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("mergeChatSummary", () => {
  it("keeps the newer preview when an older read of the same seq arrives", () => {
    const recalled = {
      ...summary(3, 3),
      revision: 2,
      lastMessage: {
        seq: 3,
        authorKind: "user" as const,
        authorId: "usr_alice",
        authorUsername: "alice",
        text: "",
        createdAt: T0,
        recalled: { userId: "usr_alice", username: "alice", at: T0 },
      },
    };
    const stale = { ...recalled, revision: 1, lastMessage: { ...recalled.lastMessage, text: "x" } };
    expect(RelayChatConversations.mergeChatSummary(recalled, stale)).toBe(recalled);
  });

  it("keeps the preview a summary without one would drop", () => {
    const withPreview = {
      ...summary(3, 3),
      lastMessage: {
        seq: 3,
        authorKind: "user" as const,
        authorId: "usr_alice",
        authorUsername: "alice",
        text: "hi",
        createdAt: T0,
      },
    };
    expect(RelayChatConversations.mergeChatSummary(withPreview, summary(3, 3)).lastMessage).toEqual(
      withPreview.lastMessage,
    );
  });

  it("counts a read still on its way against new messages", () => {
    // Read up to 5 here; the relay answers with 2 new messages but still its older read of 3.
    const merged = RelayChatConversations.mergeChatSummary(summary(5, 5), {
      ...summary(7, 3),
      unreadCount: 4,
    });
    expect(merged).toMatchObject({ lastReadSeq: 5, unreadCount: 2 });
  });

  it("takes permissions only from the newer meta, even when it has none", () => {
    const admin = {
      ...summary(3, 3),
      metaRevision: 4,
      permissions: ["chat.links.manage" as const],
    };
    // A relay rolled back to one that sends no permissions: the role rules apply again.
    const rolledBack = { ...summary(4, 3), metaRevision: 5 };
    expect(RelayChatConversations.mergeChatSummary(admin, rolledBack).permissions).toBeUndefined();
    // An older meta that saw further messages keeps the newer meta's list.
    const demoted = { ...summary(3, 3), metaRevision: 6, permissions: [] };
    const late = { ...summary(5, 3), metaRevision: 4, permissions: ["chat.links.manage" as const] };
    const merged = RelayChatConversations.mergeChatSummary(demoted, late);
    expect(merged).toMatchObject({ seq: 5, permissions: [] });
    // A newer meta without the list never keeps an older one's, whichever saw further.
    const bare = { ...summary(3, 3), metaRevision: 7 };
    expect(
      RelayChatConversations.mergeChatSummary(bare, { ...late, seq: 6 }).permissions,
    ).toBeUndefined();
  });
});

const timelineState = (chat: RelayChatConversations.RelayChatConversations["Service"]) =>
  chat.timeline(CONVERSATION).pipe(Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow));
