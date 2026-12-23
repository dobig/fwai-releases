// fwai: chat tool calls run on the client's own chat services, the ones its chat screens use:
// against the relay fake the conversation service runs on in tests, and, for the rest of the
// actions, an in-memory service that records what each one changed.
import {
  type ChatConversationSummary,
  type FwaiChatClientRequest,
  FwaiChatToolResult,
  type RelayChatPreferencesUpdate,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Connectivity from "../connection/connectivity.ts";
import { ConnectionBlockedError, ConnectionTransientError } from "../connection/model.ts";
import * as RelayChat from "../relay/chat.ts";
import * as RelayChatConversations from "../relay/chatConversations.ts";
import {
  ManagedRelayRequestFailedError,
  ManagedRelayRequestTimeoutError,
} from "../relay/managedRelay.ts";
import {
  CONVERSATION,
  groupSummary,
  invitation,
  makeHarness,
  message,
  until,
} from "../relay/testkit/chatConversations.ts";
import {
  fwaiChatFailureText,
  fwaiChatInviteToken,
  runFwaiChatClientRequest,
} from "./fwaiChatClientAction.ts";

const options = { inviteUrl: (token: string) => `https://app.test/chat/invite/${token}` };

const decodeResult = Schema.decodeUnknownEffect(FwaiChatToolResult);

/** Runs one call; every answer must be what the tool's result schema allows. */
const run = (chat: FwaiChatClientRequest) =>
  runFwaiChatClientRequest(chat, options).pipe(
    Effect.tap((result) => decodeResult(result).pipe(Effect.orDie)),
  );

const failureOf = (chat: FwaiChatClientRequest) =>
  runFwaiChatClientRequest(chat, options).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

/** The account's switch as the client holds it; updates land in `updates`. */
const relayChat = (
  preferences: SubscriptionRef.SubscriptionRef<RelayChat.RelayChatPreferencesState>,
  updates: Array<RelayChatPreferencesUpdate>,
) =>
  Layer.succeed(RelayChat.RelayChat, {
    preferences,
    refreshPreferences: Effect.void,
    update: (update: RelayChatPreferencesUpdate) =>
      Effect.sync(() => updates.push(update)).pipe(
        Effect.andThen(
          SubscriptionRef.update(preferences, (state) => ({
            ...state,
            enabled: update.enabled ?? state.enabled,
            discoverable: update.discoverable ?? state.discoverable,
            pushPreview: update.pushPreview ?? state.pushPreview,
          })),
        ),
      ),
  } as unknown as RelayChat.RelayChat["Service"]);

const connectivity = (online: Effect.Effect<boolean>) =>
  Connectivity.layer({
    status: online.pipe(Effect.map((up) => (up ? ("online" as const) : ("offline" as const)))),
    changes: Stream.empty,
  });

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const withHarness = (harness: Harness, updates: Array<RelayChatPreferencesUpdate> = []) =>
  Layer.mergeAll(
    harness.layer,
    relayChat(harness.preferences, updates),
    connectivity(Ref.get(harness.online)),
  );

it.effect("reads, sends, edits, recalls and marks read as the chat screens do", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Ref.set(harness.messages, [
      message(1, "usr_alice", "one", null),
      message(2, "usr_alice", "two", null),
    ]);
    yield* Effect.gen(function* () {
      const listed = yield* run({ tool: "read", input: { action: "conversations" } });
      expect(listed.conversations?.map((it) => it.id)).toEqual([CONVERSATION]);

      const read = yield* run({
        tool: "read",
        input: { action: "messages", conversationId: CONVERSATION, limit: 1 },
      });
      expect(read.messages?.map((it) => it.body)).toEqual(["two"]);
      expect(read.hasOlder).toBe(true);
      const older = yield* run({
        tool: "read",
        input: { action: "messages", conversationId: CONVERSATION, before: 2 },
      });
      expect(older.messages?.map((it) => it.body)).toEqual(["one"]);
      expect(older.hasOlder).toBe(false);
      yield* run({ tool: "send", input: { action: "mark_read", conversationId: CONVERSATION } });
      expect(yield* SubscriptionRef.get(harness.calls)).toContain("read:2");

      const sent = yield* run({
        tool: "send",
        input: { action: "send", conversationId: CONVERSATION, body: "hello from the agent" },
      });
      expect(sent).toEqual({ seq: 3 });
      expect((yield* Ref.get(harness.messages)).at(-1)).toMatchObject({
        seq: 3,
        authorId: "usr_me",
        body: "hello from the agent",
      });

      yield* run({
        tool: "send",
        input: { action: "edit", conversationId: CONVERSATION, seq: 3, body: "hello, edited" },
      });
      expect((yield* Ref.get(harness.messages)).at(-1)?.body).toBe("hello, edited");
      yield* run({
        tool: "send",
        input: { action: "recall", conversationId: CONVERSATION, seq: 3 },
      });
      expect((yield* Ref.get(harness.messages)).at(-1)?.recalled).toBeDefined();

      const hidden = yield* run({
        tool: "send",
        input: { action: "hide", conversationId: CONVERSATION },
      });
      expect(hidden.conversation?.hidden).toBe(true);
      const shown = yield* run({
        tool: "send",
        input: { action: "unhide", conversationId: CONVERSATION },
      });
      expect(shown.conversation?.hidden).toBe(false);
    }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);
  }),
);

it.effect("a refused send is not left on the screen and the agent hears why", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Ref.set(harness.failSends, true);
    yield* Effect.gen(function* () {
      const why = yield* failureOf({
        tool: "send",
        input: { action: "send", conversationId: CONVERSATION, body: "lost" },
      });
      expect(why).toContain("Not sent");
      const chat = yield* RelayChatConversations.RelayChatConversations;
      const timeline = yield* Stream.runHead(chat.timeline(CONVERSATION));
      expect(Option.getOrThrow(timeline).pending).toEqual([]);
    }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);
  }),
);

it.effect("group invitations: waiting ones read, accepted and declined", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Ref.set(harness.received, [
      invitation("inv-1", "usr_me"),
      invitation("inv-2", "usr_me"),
    ]);
    yield* Effect.gen(function* () {
      const pending = yield* run({ tool: "read", input: { action: "pending" } });
      expect(pending.invitations?.map((it) => it.id)).toEqual(["inv-1", "inv-2"]);
      const joined = yield* run({
        tool: "group",
        input: { action: "accept", invitationId: "inv-1" },
      });
      expect(joined.conversation?.id).toBe("g-joined");
      yield* run({ tool: "group", input: { action: "decline", invitationId: "inv-2" } });
      expect(yield* Ref.get(harness.received)).toEqual([]);
      expect(yield* SubscriptionRef.get(harness.calls)).toEqual(
        expect.arrayContaining(["accept:inv-1", "decline:inv-2"]),
      );

      yield* Ref.set(harness.groups, [groupSummary("owner")]);
      const invited = yield* run({
        tool: "group",
        input: { action: "invite", conversationId: "g1", userIds: ["usr_bob"] },
      });
      expect(invited.invited).toEqual([{ userId: "usr_bob", outcome: "invited" }]);
      const left = yield* run({ tool: "group", input: { action: "leave", conversationId: "g1" } });
      expect(left.conversation?.state).toBe("left");
    }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);
  }),
);

it.effect("nothing but preferences runs while messages are off or no one is signed in", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({ enabled: false });
    const updates: Array<RelayChatPreferencesUpdate> = [];
    yield* Effect.gen(function* () {
      const off = yield* failureOf({ tool: "read", input: { action: "conversations" } });
      expect(off).toContain("turn them on");
      const on = yield* run({ tool: "preferences", input: { action: "update", enabled: true } });
      expect(on.preferences).toMatchObject({ enabled: true });
      const offAgain = yield* run({
        tool: "preferences",
        input: { action: "update", enabled: false, discoverable: false },
      });
      expect(offAgain.preferences).toMatchObject({ enabled: false, discoverable: false });
      expect(updates).toEqual([{ enabled: true }, { enabled: false, discoverable: false }]);

      yield* SubscriptionRef.update(harness.preferences, (state) => ({
        ...state,
        signedIn: false,
        accountId: undefined,
      }));
      const signedOut = yield* failureOf({ tool: "preferences", input: { action: "read" } });
      expect(signedOut).toContain("not signed in");
    }).pipe(Effect.provide(withHarness(harness, updates)), Effect.scoped);
  }),
);

it.effect(
  "conversation details: a direct chat, a group read fresh, and one that is not there",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.groups, [groupSummary("owner")]);
      yield* Ref.set(harness.sent, [invitation("inv-bob", "usr_bob")]);
      yield* Effect.gen(function* () {
        const dm = yield* run({
          tool: "read",
          input: { action: "conversation", conversationId: CONVERSATION },
        });
        expect(dm.conversation?.kind).toBe("dm");
        expect(dm.links).toBeUndefined();

        const group = yield* run({
          tool: "read",
          input: { action: "conversation", conversationId: "g1" },
        });
        expect(group.conversation?.title).toBe("Launch");
        expect(group.invitations?.map((it) => it.id)).toEqual(["inv-bob"]);
        // No screen shows the group: the details are read from the relay for this call.
        yield* Ref.set(harness.sent, []);
        const again = yield* run({
          tool: "group",
          input: { action: "links", conversationId: "g1" },
        });
        expect(again.links).toEqual([]);
        const calls = yield* SubscriptionRef.get(harness.calls);
        expect(calls.filter((it) => it === "group-links:g1").length).toBe(2);

        const missing = yield* failureOf({
          tool: "read",
          input: { action: "conversation", conversationId: "nope" },
        });
        expect(missing).toContain("No conversation `nope`");
        const unknownRead = yield* failureOf({
          tool: "send",
          input: { action: "mark_read", conversationId: "nope", seq: 1 },
        });
        expect(unknownRead).toContain("No conversation `nope`");
      }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);
    }),
);

it.effect("messages page back past the first page", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Ref.set(
      harness.messages,
      Array.from({ length: 60 }, (_, i) => message(i + 1, "usr_alice", `m${i + 1}`, null)),
    );
    yield* Effect.gen(function* () {
      const read = yield* run({
        tool: "read",
        input: { action: "messages", conversationId: CONVERSATION, limit: 55 },
      });
      expect(read.messages?.length).toBe(55);
      expect(read.messages?.[0]?.body).toBe("m6");
      expect(read.messages?.at(-1)?.body).toBe("m60");
      expect(read.hasOlder).toBe(true);
      // The timeline opens on a page of 50; the rest came from paging back.
      expect(yield* SubscriptionRef.get(harness.calls)).toContain(
        `messages:${JSON.stringify({ limit: 50 })}`,
      );
    }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);
  }),
);

it.effect("offline, a conversation this device holds still reads", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Ref.set(harness.messages, [message(1, "usr_alice", "kept here", null)]);
    yield* Effect.gen(function* () {
      const online = yield* run({
        tool: "read",
        input: { action: "messages", conversationId: CONVERSATION },
      });
      expect(online.messages?.map((it) => it.body)).toEqual(["kept here"]);
      yield* Ref.set(harness.online, false);
      const offline = yield* run({
        tool: "read",
        input: { action: "messages", conversationId: CONVERSATION },
      });
      expect(offline.messages?.map((it) => it.body)).toEqual(["kept here"]);
    }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);
  }),
);

it.effect("a conversation no sync pass pulled yet reads at once, watched or not", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Effect.gen(function* () {
      const chat = yield* RelayChatConversations.RelayChatConversations;
      yield* until(chat.conversations, (state) => state.loaded);
      // Written after the first pass: nothing on this device has pulled it.
      yield* Ref.set(harness.messages, [message(1, "usr_alice", "first words", null)]);
      const unwatched = yield* chat.readTimelineNow(CONVERSATION);
      expect(unwatched.loaded).toBe(true);
      expect(unwatched.messages.map((it) => it.body)).toEqual(["first words"]);

      yield* Ref.update(harness.messages, (all) => [
        ...all,
        message(2, "usr_alice", "second words", null),
      ]);
      const read = yield* run({
        tool: "read",
        input: { action: "messages", conversationId: CONVERSATION },
      });
      expect(read.messages?.map((it) => it.body)).toEqual(["first words", "second words"]);
    }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);
  }),
);

it.effect("a group read the account changed under answers stale, not an empty group", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Ref.set(harness.groups, [groupSummary("owner")]);
    yield* Effect.gen(function* () {
      const chat = yield* RelayChatConversations.RelayChatConversations;
      yield* until(chat.conversations, (state) => state.loaded);
      const gate = yield* Deferred.make<void>();
      yield* Ref.set(harness.groupGate, Option.some(gate));
      const reading = yield* chat.readGroupNow("g1").pipe(Effect.flip, Effect.forkScoped);
      yield* until(harness.calls, (calls) => calls.includes("group-invitations:g1"));
      yield* Ref.set(harness.account, "usr_other");
      yield* chat.refresh;
      yield* Deferred.succeed(gate, undefined);
      const error = yield* Fiber.join(reading);
      expect(error._tag).toBe("ChatStaleError");
    }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);
  }),
);

it.effect("a failed list is read again once; offline with nothing loaded fails at once", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Ref.set(harness.failLists, 1);
    yield* Effect.gen(function* () {
      const chat = yield* RelayChatConversations.RelayChatConversations;
      yield* until(chat.conversations, (state) => Option.isSome(state.error));
      const listed = yield* run({ tool: "read", input: { action: "conversations" } });
      expect(listed.conversations?.map((it) => it.id)).toEqual([CONVERSATION]);
    }).pipe(Effect.provide(withHarness(harness)), Effect.scoped);

    const offline = yield* makeHarness({ online: false });
    yield* Effect.gen(function* () {
      const why = yield* failureOf({ tool: "read", input: { action: "contacts" } });
      expect(why).toContain("offline");
    }).pipe(Effect.provide(withHarness(offline)), Effect.scoped);
  }),
);

const summaryOf = (id: string, kind: "dm" | "group" = "group"): ChatConversationSummary => ({
  ...groupSummary("owner"),
  id,
  kind,
});

const relayDown = new ConnectionTransientError({
  reason: "relay-unavailable",
  detail: "the relay did not answer",
});

/** Every other action, recorded on an in-memory service holding only what they call. */
it.effect("every other action reaches its chat service call", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const did = (call: string) => Effect.sync(() => calls.push(call));
    const summary = (call: string, id: string) => did(call).pipe(Effect.as(summaryOf(id)));
    const preferences = yield* SubscriptionRef.make<RelayChat.RelayChatPreferencesState>({
      ...RelayChat.EMPTY_RELAY_CHAT_PREFERENCES_STATE,
      enabled: true,
      ready: true,
      loaded: true,
      signedIn: true,
      accountId: "usr_me",
    });
    const localHistory = yield* SubscriptionRef.make<RelayChatConversations.ChatLocalHistoryState>({
      accountId: "usr_me",
      present: true,
      persistent: true,
      closedElsewhere: false,
      generation: 0,
    });
    const created = (id: string, kind: "contact" | "group") => ({
      id,
      token: `tok-${id}-aaaaaaaaaaaaaaaa`,
      kind,
      expiresAt: "2026-12-12T10:00:00.000Z",
      maxUses: 10,
    });
    const service = {
      localHistory,
      conversations: yield* SubscriptionRef.make({
        ...RelayChatConversations.EMPTY_CHAT_CONVERSATIONS_STATE,
        loaded: true,
        conversations: [summaryOf("c1", "dm"), summaryOf("g1")],
      }),
      hiddenConversations: yield* SubscriptionRef.make({
        ...RelayChatConversations.EMPTY_CHAT_HIDDEN_CONVERSATIONS_STATE,
        loaded: true,
        conversations: [{ ...summaryOf("c-hidden", "dm"), hidden: true, seq: 9 }],
      }),
      loadHidden: did("load-hidden"),
      refresh: Effect.void,
      contacts: yield* SubscriptionRef.make({
        ...RelayChatConversations.EMPTY_CHAT_CONTACTS_STATE,
        loaded: true,
        contacts: [
          { userId: "usr_alice", username: "alice", createdAt: "2026-12-05T10:00:00.000Z" },
        ],
      }),
      timeline: () =>
        Stream.make({
          ...RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE,
          loaded: true,
          hasOlder: true,
          messages: [message(5, "usr_alice", "five", null)],
        }),
      readTimelineNow: () =>
        Effect.succeed({
          ...RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE,
          loaded: true,
          hasOlder: true,
          messages: [message(5, "usr_alice", "five", null)],
        }),
      loadOlderMessages: () => did("load-older").pipe(Effect.andThen(Effect.fail(relayDown))),
      readGroupNow: (id: string) =>
        did(`read-group:${id}`).pipe(
          Effect.as({ ...RelayChatConversations.EMPTY_CHAT_GROUP_STATE, loaded: true }),
        ),
      sendForOutcome: (
        id: string,
        body: string,
        mentions: ReadonlyArray<{ readonly kind: string; readonly id: string }>,
        attachments: ReadonlyArray<unknown>,
        replyToSeq?: number,
      ) =>
        did(
          `send:${id}:${body}:${mentions.map((it) => `${it.kind}/${it.id}`).join(",")}:${attachments.length}:${replyToSeq}`,
        ).pipe(
          Effect.as({
            status: "sent" as const,
            clientMessageId: "cm-1",
            message: { ...message(7, "usr_me", body, "cm-1"), conversationId: id },
          }),
        ),
      markRead: (id: string, seq: number) => did(`read:${id}:${seq}`),
      openDm: (userId: string) => summary(`dm:${userId}`, "dm-1"),
      setMuted: (id: string, muted: boolean) => summary(`muted:${id}:${muted}`, id),
      clearConversation: (id: string) => summary(`clear:${id}`, id),
      search: (query: { readonly q: string }) =>
        did(`search:${query.q}`).pipe(Effect.as({ hits: [], nextCursor: null })),
      createGroup: (title: string) => summary(`create:${title}`, "g-new"),
      renameGroup: (id: string, title: string) => summary(`rename:${id}:${title}`, id),
      revokeInvitation: (id: string, invitationId: string) => did(`uninvite:${id}:${invitationId}`),
      createGroupLink: (
        id: string,
        link: { readonly expiresInSeconds: number; readonly maxUses: number },
      ) =>
        did(`link:${id}:${link.expiresInSeconds}:${link.maxUses}`).pipe(
          Effect.as({ ...created("link-1", "group"), maxUses: link.maxUses }),
        ),
      revokeGroupLink: (id: string, inviteId: string) => did(`revoke-link:${id}:${inviteId}`),
      joinGroup: (token: string) => summary(`join:${token}`, "g-joined"),
      setMemberRole: (id: string, userId: string, role: string) =>
        summary(`role:${id}:${userId}:${role}`, id),
      removeMember: (id: string, userId: string) => summary(`remove:${id}:${userId}`, id),
      transferGroup: (id: string, userId: string) => summary(`transfer:${id}:${userId}`, id),
      dissolveGroup: (id: string) => summary(`dissolve:${id}`, id),
      addContact: (query: string) =>
        did(`add:${query}`).pipe(
          Effect.as({
            outcome: "sent" as const,
            person: { userId: "usr_bob", username: "bob" },
            requests: { incoming: [], outgoing: [] },
          }),
        ),
      acceptContactRequest: (requestId: string) =>
        did(`accept-request:${requestId}`).pipe(
          Effect.as({ userId: "usr_bob", username: "bob", createdAt: "2026-12-05T10:00:00.000Z" }),
        ),
      ignoreContactRequest: (requestId: string) => did(`ignore-request:${requestId}`),
      blockContactRequest: (requestId: string) => did(`block-request:${requestId}`),
      withdrawContactRequest: (requestId: string) => did(`withdraw-request:${requestId}`),
      createContactInvite: did("contact-link").pipe(Effect.as(created("cl-1", "contact"))),
      acceptInvite: (token: string) =>
        did(`accept-link:${token}`).pipe(
          Effect.as({ userId: "usr_dan", username: "dan", createdAt: "2026-12-05T10:00:00.000Z" }),
        ),
      removeContact: (userId: string) => did(`delete-contact:${userId}`),
      block: (userId: string) => did(`block:${userId}`),
      unblock: (userId: string) => did(`unblock:${userId}`),
      deleteLocalHistory: () =>
        did("delete-local-history").pipe(
          Effect.andThen(SubscriptionRef.update(localHistory, (it) => ({ ...it, present: false }))),
        ),
    };
    const updates: Array<RelayChatPreferencesUpdate> = [];
    const layer = Layer.mergeAll(
      Layer.succeed(
        RelayChatConversations.RelayChatConversations,
        service as unknown as RelayChatConversations.RelayChatConversations["Service"],
      ),
      relayChat(preferences, updates),
      connectivity(Effect.succeed(true)),
    );
    yield* Effect.gen(function* () {
      const hidden = yield* run({ tool: "read", input: { action: "conversations", hidden: true } });
      expect(hidden.conversations?.map((it) => it.id)).toEqual(["c-hidden"]);
      const detail = yield* run({
        tool: "read",
        input: { action: "conversation", conversationId: "c-hidden" },
      });
      expect(detail.conversation?.hidden).toBe(true);
      yield* run({ tool: "send", input: { action: "mark_read", conversationId: "c-hidden" } });

      const paged = yield* failureOf({
        tool: "read",
        input: { action: "messages", conversationId: "c1", limit: 5 },
      });
      expect(paged).toContain("the relay did not answer");

      const dm = yield* run({ tool: "send", input: { action: "open_dm", userId: "usr_alice" } });
      expect(dm.conversation?.id).toBe("dm-1");
      const sent = yield* run({
        tool: "send",
        input: {
          action: "send",
          conversationId: "g1",
          body: "@alice see above",
          mentions: [{ kind: "user", id: "usr_alice" }],
          replyToSeq: 4,
        },
      });
      expect(sent).toEqual({ seq: 7 });
      for (const input of [
        { action: "mute", conversationId: "c1" },
        { action: "unmute", conversationId: "c1" },
        { action: "clear", conversationId: "c1" },
      ] as const) {
        yield* run({ tool: "send", input });
      }
      yield* run({ tool: "read", input: { action: "search", q: "launch" } });
      const contacts = yield* run({ tool: "read", input: { action: "contacts" } });
      expect(contacts.contacts?.map((it) => it.userId)).toEqual(["usr_alice"]);

      const group = yield* run({ tool: "group", input: { action: "create", title: "Launch" } });
      expect(group.conversation?.id).toBe("g-new");
      const link = yield* run({
        tool: "group",
        input: { action: "link", conversationId: "g1", days: 1, uses: 100 },
      });
      expect(link.link).toEqual({
        id: "link-1",
        url: "https://app.test/chat/invite/tok-link-1-aaaaaaaaaaaaaaaa",
        expiresAt: "2026-12-12T10:00:00.000Z",
        maxUses: 100,
      });
      for (const input of [
        { action: "rename", conversationId: "g1", title: "Launch v2" },
        { action: "uninvite", conversationId: "g1", invitationId: "inv-9" },
        { action: "revoke_link", conversationId: "g1", inviteId: "link-1" },
        { action: "join", token: "https://app.test/chat/invite/tok2-aaaaaaaaaaaaaaaa" },
        { action: "role", conversationId: "g1", userId: "usr_bob", role: "admin" },
        { action: "role", conversationId: "g1", userId: "usr_bob", role: "member" },
        { action: "remove", conversationId: "g1", userId: "usr_bob" },
        { action: "transfer", conversationId: "g1", userId: "usr_alice" },
        { action: "dissolve", conversationId: "g1" },
      ] as const) {
        yield* run({ tool: "group", input });
      }
      const badLink = yield* failureOf({ tool: "group", input: { action: "join", token: "%%" } });
      expect(badLink).toContain("not a chat invite link");

      const added = yield* run({ tool: "contacts", input: { action: "add", query: "bob" } });
      expect(added.added).toEqual({
        outcome: "sent",
        person: { userId: "usr_bob", username: "bob" },
      });
      const contactLink = yield* run({ tool: "contacts", input: { action: "link" } });
      expect(contactLink.link?.url).toBe("https://app.test/chat/invite/tok-cl-1-aaaaaaaaaaaaaaaa");
      const viaLink = yield* run({
        tool: "contacts",
        input: { action: "accept_link", token: "fwai://chat/invite/tok3-aaaaaaaaaaaaaaaa" },
      });
      expect(viaLink.contact?.userId).toBe("usr_dan");
      for (const input of [
        { action: "accept", requestId: "req-1" },
        { action: "ignore", requestId: "req-2" },
        { action: "block_request", requestId: "req-4" },
        { action: "withdraw", requestId: "req-3" },
        { action: "delete", userId: "usr_bob" },
        { action: "block", userId: "usr_carol" },
        { action: "unblock", userId: "usr_carol" },
      ] as const) {
        yield* run({ tool: "contacts", input });
      }

      const before = yield* run({ tool: "preferences", input: { action: "read" } });
      expect(before.preferences).toEqual({
        enabled: true,
        discoverable: true,
        pushPreview: true,
        localHistory: true,
      });
      const quiet = yield* run({
        tool: "preferences",
        input: { action: "update", pushPreview: false },
      });
      expect(quiet.preferences?.pushPreview).toBe(false);
      const loud = yield* run({
        tool: "preferences",
        input: { action: "update", pushPreview: true },
      });
      expect(loud.preferences?.pushPreview).toBe(true);
      expect(updates).toEqual([{ pushPreview: false }, { pushPreview: true }]);
      const cleared = yield* run({
        tool: "preferences",
        input: { action: "clear_local_history" },
      });
      expect(cleared).toEqual({ done: true });
      const after = yield* run({ tool: "preferences", input: { action: "read" } });
      expect(after.preferences?.localHistory).toBe(false);
      // Offline before the relay answered: the device's history still goes.
      yield* SubscriptionRef.update(preferences, (it) => ({ ...it, loaded: false }));
      const offlineClear = yield* run({
        tool: "preferences",
        input: { action: "clear_local_history" },
      });
      expect(offlineClear).toEqual({ done: true });

      expect(calls.filter((it) => it !== "load-hidden")).toEqual([
        "read:c-hidden:9",
        "load-older",
        "dm:usr_alice",
        "send:g1:@alice see above:user/usr_alice:0:4",
        "muted:c1:true",
        "muted:c1:false",
        "clear:c1",
        "search:launch",
        "create:Launch",
        "link:g1:86400:100",
        "rename:g1:Launch v2",
        "uninvite:g1:inv-9",
        "revoke-link:g1:link-1",
        "join:tok2-aaaaaaaaaaaaaaaa",
        "role:g1:usr_bob:admin",
        "role:g1:usr_bob:member",
        "remove:g1:usr_bob",
        "transfer:g1:usr_alice",
        "dissolve:g1",
        "add:bob",
        "contact-link",
        "accept-link:tok3-aaaaaaaaaaaaaaaa",
        "accept-request:req-1",
        "ignore-request:req-2",
        "block-request:req-4",
        "withdraw-request:req-3",
        "delete-contact:usr_bob",
        "block:usr_carol",
        "unblock:usr_carol",
        "delete-local-history",
        "delete-local-history",
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }),
);

it("says what each failure means instead of a bare refusal", () => {
  expect(fwaiChatFailureText(new RelayChatConversations.ChatStaleError())).toContain("changed");
  expect(
    fwaiChatFailureText(new RelayChatConversations.ChatLocalHistoryError({ step: "destroy" })),
  ).toContain("destroy");
  expect(fwaiChatFailureText(relayDown)).toBe(
    "Could not reach chat (relay-unavailable): the relay did not answer",
  );
  expect(
    fwaiChatFailureText(
      new ConnectionBlockedError({ reason: "configuration", detail: "no relay configured" }),
    ),
  ).toContain("no relay configured");
  expect(
    fwaiChatFailureText(
      new ManagedRelayRequestFailedError({
        action: "call relay chat",
        cause: { _tag: "RelayChatRefusedError", code: "not_contact" },
      }),
    ),
  ).toBe("Chat refused: not_contact.");
  expect(
    fwaiChatFailureText(
      new ManagedRelayRequestTimeoutError({
        activity: "Relay chat call",
        timeoutMs: 1000,
        traceId: null,
      }),
    ),
  ).toContain("offline");
});

it("takes an invite's token from a link or the token, and nothing else", () => {
  const token = "abcdefghijklmnop1234";
  expect(fwaiChatInviteToken(`https://app.fwai.dev/chat/invite/${token}?x=1`)).toBe(token);
  expect(fwaiChatInviteToken(`fwai://chat/invite/${token}`)).toBe(token);
  expect(fwaiChatInviteToken(` ${token} `)).toBe(token);
  expect(fwaiChatInviteToken("https://app.fwai.dev/chat/invite/%E0%A4%A")).toBeNull();
  expect(fwaiChatInviteToken("https://app.fwai.dev/chat/invite/")).toBeNull();
  expect(fwaiChatInviteToken("")).toBeNull();
  expect(fwaiChatInviteToken("https://app.fwai.dev/invite/abc")).toBeNull();
});
