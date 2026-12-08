import type {
  ChatConversationSummary,
  ChatMessage,
  RelayChatMessagesQuery,
  RelayChatSearchQuery,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChat from "./chat.ts";
import * as RelayChatConversations from "./chatConversations.ts";
import * as ManagedRelay from "./managedRelay.ts";
import { RelaySharedThreads } from "./sharedThreads.ts";
import type * as SharedThreads from "./sharedThreads.ts";
import * as Connectivity from "../connection/connectivity.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

// Jumping to a search hit: the timeline keeps one unbroken run of the newest messages, and
// an older hit opens a window beside it that pages until it joins them.

const ID = "c1";
const T0 = "2026-12-05T10:00:00.000Z";
const TOTAL = 300;

const message = (seq: number, body = `m${seq}`): ChatMessage => ({
  conversationId: ID,
  seq,
  authorKind: "user",
  authorId: "usr_alice",
  authorUsername: "alice",
  clientMessageId: null,
  body,
  mentions: [],
  replyToSeq: null,
  createdAt: T0,
});

const summary = (seq: number): ChatConversationSummary => ({
  id: ID,
  kind: "dm",
  title: null,
  seq,
  lastReadSeq: seq,
  unreadCount: 0,
  lastMessage: null,
  muted: false,
  state: "active",
  members: [],
  canSend: true,
  readonlyReason: null,
  updatedAt: T0,
});

const makeHarness = Effect.gen(function* () {
  const messages = yield* Ref.make(Array.from({ length: TOTAL }, (_, index) => message(index + 1)));
  const calls = yield* Ref.make<ReadonlyArray<string>>([]);
  /** A forward read waits on this, when set. */
  const newerGate = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.none());
  const chatChanges = yield* PubSub.unbounded<SharedThreads.ChatChange>();
  const current = Effect.map(Ref.get(messages), (all) => ({
    ...summary(all.at(-1)?.seq ?? 0),
    revision: Math.max(0, ...all.map((m) => m.revision ?? 0)),
  }));
  const client = {
    listChatConversations: () =>
      Effect.map(current, (conversation) => ({ conversations: [conversation] })),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatMessages: ({ query }: { readonly query: RelayChatMessagesQuery }) =>
      Effect.gen(function* () {
        yield* Ref.update(calls, (all) => [...all, `messages:${JSON.stringify(query)}`]);
        const gate = yield* Ref.get(newerGate);
        if (query.after !== undefined && Option.isSome(gate)) yield* Deferred.await(gate.value);
        const all = yield* Ref.get(messages);
        const limit = query.limit ?? 50;
        const rest =
          query.changedAfter !== undefined
            ? all.filter((m) => (m.revision ?? 0) > query.changedAfter!)
            : query.after !== undefined
              ? all.filter((m) => m.seq > query.after!)
              : query.before === undefined
                ? all
                : all.filter((m) => m.seq < query.before!);
        const page = query.after !== undefined ? rest.slice(0, limit) : rest.slice(-limit);
        return { messages: page, hasMore: rest.length > limit, conversation: yield* current };
      }),
    searchChatMessages: ({ query }: { readonly query: RelayChatSearchQuery }) =>
      Effect.gen(function* () {
        yield* Ref.update(calls, (all) => [...all, `search:${JSON.stringify(query)}`]);
        return {
          hits: [
            {
              conversationId: ID,
              seq: 3,
              authorKind: "user" as const,
              authorId: "usr_alice",
              authorName: "alice",
              createdAt: T0,
              snippet: "m3",
            },
          ],
          nextCursor: null,
        };
      }),
  };
  const relay = {
    chatCall: (call: {
      readonly request: {
        readonly call: (client: never, headers: unknown) => Effect.Effect<unknown, never>;
      };
    }) => call.request.call(client as never, { authorization: "DPoP t", dpop: "p" }),
  } as unknown as ManagedRelay.ManagedRelayClient["Service"];
  const preferences = yield* SubscriptionRef.make<RelayChat.RelayChatPreferencesState>({
    ...RelayChat.EMPTY_RELAY_CHAT_PREFERENCES_STATE,
    enabled: true,
    loaded: true,
    ready: true,
    signedIn: true,
    accountId: "usr_me",
  });
  const layer = RelayChatConversations.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
        Layer.succeed(RelaySharedThreads, {
          chatChanges,
        } as unknown as RelaySharedThreads["Service"]),
        Layer.succeed(RelayChat.RelayChat, {
          preferences,
        } as unknown as RelayChat.RelayChat["Service"]),
        Layer.succeed(
          ClientCapabilities.CloudSession,
          ClientCapabilities.CloudSession.of({
            identity: Effect.succeedSome({ accountId: "usr_me" }),
            clerkToken: Effect.succeed("token"),
          }),
        ),
        Layer.succeed(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: Effect.succeed("online"),
            changes: Stream.empty,
          }),
        ),
      ),
    ),
  );
  /** Someone edits a message on another device; the push channel hints. */
  const editRemotely = (seq: number, body: string) =>
    Effect.gen(function* () {
      yield* Ref.update(messages, (all) =>
        all.map((m) => (m.seq === seq ? { ...m, body, revision: 1, editedAt: T0 } : m)),
      );
      yield* PubSub.publish(chatChanges, { type: "chat-changed", conversationId: ID });
    });
  return { layer, calls, editRemotely, newerGate };
});

const service = RelayChatConversations.RelayChatConversations.pipe(Effect.map((chat) => chat));

const until = <A>(ref: SubscriptionRef.SubscriptionRef<A>, predicate: (value: A) => boolean) =>
  SubscriptionRef.changes(ref).pipe(
    Stream.filter(predicate),
    Stream.take(1),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const watch = Effect.fn("ChatSearchTest.watch")(function* () {
  const chat = yield* service;
  const latest = yield* SubscriptionRef.make(RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE);
  yield* chat.timeline(ID).pipe(
    Stream.runForEach((state) => SubscriptionRef.set(latest, state)),
    Effect.forkScoped,
  );
  return latest;
});

const seqs = (list: ReadonlyArray<ChatMessage>) => [list[0]?.seq, list.at(-1)?.seq];

describe("RelayChatConversations search and jumps", () => {
  it.effect("opens a window around an old hit and pages it newer until it joins the timeline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch();
        const loaded = yield* until(timeline, (state) => state.loaded);
        expect(seqs(loaded.messages)).toEqual([251, 300]);

        // A hit the timeline holds needs no read.
        yield* chat.jumpTo(ID, 260);
        expect((yield* SubscriptionRef.get(timeline)).around).toBeNull();

        yield* chat.jumpTo(ID, 100);
        let state = yield* until(timeline, (it) => it.around !== null);
        expect(state.around).toMatchObject({ anchorSeq: 100, hasOlder: true });
        expect(seqs(state.around!.messages)).toEqual([71, 120]);
        // The timeline itself is untouched: still the newest run.
        expect(seqs(state.messages)).toEqual([251, 300]);

        yield* chat.loadOlder(ID);
        state = yield* until(timeline, (it) => it.around?.messages[0]?.seq === 21);
        expect(seqs(state.messages)).toEqual([251, 300]);

        // Edits reach the window as well.
        yield* harness.editRemotely(90, "edited");
        state = yield* until(
          timeline,
          (it) => it.around?.messages.find((m) => m.seq === 90)?.body === "edited",
        );

        yield* chat.loadNewer(ID);
        yield* chat.loadNewer(ID);
        state = yield* SubscriptionRef.get(timeline);
        expect(seqs(state.around!.messages)).toEqual([21, 220]);
        yield* chat.loadNewer(ID);
        state = yield* until(timeline, (it) => it.around === null);
        expect(seqs(state.messages)).toEqual([21, 300]);
        expect(state.messages).toHaveLength(280);
        expect(state.hasOlder).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("joins at once when the hit is just before the timeline, and closes on leave", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch();
        yield* until(timeline, (state) => state.loaded);

        yield* chat.jumpTo(ID, 240);
        const joined = yield* SubscriptionRef.get(timeline);
        expect(joined.around).toBeNull();
        expect(seqs(joined.messages)).toEqual([211, 300]);

        yield* chat.jumpTo(ID, 5);
        expect((yield* SubscriptionRef.get(timeline)).around).not.toBeNull();
        yield* chat.leaveAround(ID);
        expect((yield* SubscriptionRef.get(timeline)).around).toBeNull();

        // Search reads this device's history (plan §2.7): every message holding "m3", newest
        // first, without asking the relay.
        const hits = (yield* chat.search({ q: "m3" })).hits;
        expect(hits.map((hit) => hit.seq)).toContain(300);
        expect(hits.every((hit) => hit.snippet.includes("m3"))).toBe(true);
        expect(hits.map((hit) => hit.seq)).toEqual(
          hits.map((hit) => hit.seq).toSorted((a, b) => b - a),
        );
        expect((yield* Ref.get(harness.calls)).some((call) => call.startsWith("search:"))).toBe(
          false,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("pages a window newer and is no longer loading once the page lands", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch();
        yield* until(timeline, (state) => state.loaded);
        yield* chat.jumpTo(ID, 100);
        // Read from this device when it holds the page (the fill behind the timeline), else from
        // the relay; either way the window is no longer loading once the page lands.
        yield* chat.loadNewer(ID);
        const after = yield* SubscriptionRef.get(timeline);
        expect(after.around?.loading).toBe(false);
        expect(after.around?.messages.at(-1)?.seq).toBe(170);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
