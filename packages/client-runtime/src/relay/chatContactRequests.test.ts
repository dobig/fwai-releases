import type {
  ChatContactRequest,
  RelayChatAddContactResponse,
  RelayChatContactRequestsResponse,
} from "@t3tools/contracts";
import { RelayChatInviteUnavailableError } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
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
import type * as RelaySharedThreads from "./sharedThreads.ts";
import { RelaySharedThreads as RelaySharedThreadsService } from "./sharedThreads.ts";
import * as Connectivity from "../connection/connectivity.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

const T0 = "2026-12-06T10:00:00.000Z";

const request = (
  id: string,
  direction: ChatContactRequest["direction"],
  userId: string,
): ChatContactRequest => ({ id, direction, userId, username: userId, createdAt: T0 });

/** The relay's side as one account sees it; calls are recorded in order. */
const makeHarness = Effect.fn("ChatContactRequestsTest.makeHarness")(function* () {
  const lists = yield* Ref.make<RelayChatContactRequestsResponse>({ incoming: [], outgoing: [] });
  const calls = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
  /** Ids the relay no longer has: answering them fails as unavailable. */
  const gone = new Set<string>();
  const record = (call: string) => SubscriptionRef.update(calls, (all) => [...all, call]);
  const unavailable = () =>
    new RelayChatInviteUnavailableError({ code: "invite_unavailable", traceId: "t" });
  const answer = (name: string, requestId: string) =>
    Effect.gen(function* () {
      yield* record(`${name}:${requestId}`);
      if (gone.has(requestId)) return yield* unavailable();
      yield* Ref.update(lists, (all) => ({
        incoming: all.incoming.filter((item) => item.id !== requestId),
        outgoing: all.outgoing.filter((item) => item.id !== requestId),
      }));
      return yield* Ref.get(lists);
    });
  const fakeChatClient = {
    listChatConversations: () => record("list").pipe(Effect.as({ conversations: [] })),
    listChatContacts: () => record("contacts").pipe(Effect.as({ contacts: [] })),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatContactRequests: () => record("requests").pipe(Effect.andThen(Ref.get(lists))),
    addChatContact: ({ payload }: { readonly payload: { readonly query: string } }) =>
      Effect.gen(function* () {
        yield* record(`add:${payload.query}`);
        if (payload.query === "nobody") {
          return { outcome: "not_found", requests: yield* Ref.get(lists) };
        }
        if (payload.query === "carol") {
          return {
            outcome: "contact_added",
            person: { userId: "carol", username: "carol" },
            requests: yield* Ref.get(lists),
          };
        }
        yield* Ref.update(lists, (all) => ({
          ...all,
          outgoing: [request(`r-${payload.query}`, "outgoing", payload.query), ...all.outgoing],
        }));
        return {
          outcome: "sent",
          person: { userId: payload.query, username: payload.query },
          requests: yield* Ref.get(lists),
        } satisfies RelayChatAddContactResponse;
      }),
    acceptChatContactRequest: ({ params }: { readonly params: { readonly requestId: string } }) =>
      answer("accept", params.requestId).pipe(
        Effect.map((requests) => ({
          contact: { userId: "alice", username: "alice", createdAt: T0 },
          requests,
        })),
      ),
    ignoreChatContactRequest: ({ params }: { readonly params: { readonly requestId: string } }) =>
      answer("ignore", params.requestId),
    blockChatContactRequest: ({ params }: { readonly params: { readonly requestId: string } }) =>
      answer("block", params.requestId),
    withdrawChatContactRequest: ({ params }: { readonly params: { readonly requestId: string } }) =>
      answer("withdraw", params.requestId),
  };
  const relay = {
    chatCall: (call: {
      readonly request: {
        readonly call: (client: never, headers: unknown) => Effect.Effect<unknown, never>;
      };
    }) => call.request.call(fakeChatClient as never, { authorization: "DPoP t", dpop: "p" }),
  } as unknown as ManagedRelay.ManagedRelayClient["Service"];
  const preferences = yield* SubscriptionRef.make<RelayChat.RelayChatPreferencesState>({
    ...RelayChat.EMPTY_RELAY_CHAT_PREFERENCES_STATE,
    enabled: true,
    loaded: true,
    ready: true,
    signedIn: true,
    accountId: "usr_me",
  });
  const chatChanges = yield* PubSub.unbounded<RelaySharedThreads.ChatChange>();
  const layer = RelayChatConversations.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
        Layer.succeed(RelaySharedThreadsService, {
          chatChanges,
        } as unknown as RelaySharedThreadsService["Service"]),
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
  return { layer, lists, calls, gone, chatChanges, preferences };
});

const until = <A>(ref: SubscriptionRef.SubscriptionRef<A>, predicate: (value: A) => boolean) =>
  SubscriptionRef.changes(ref).pipe(
    Stream.filter(predicate),
    Stream.take(1),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const service = RelayChatConversations.RelayChatConversations.pipe(Effect.map((chat) => chat));

describe("RelayChatConversations contact requests", () => {
  it.effect("loads requests with invitations and re-reads them on a hint", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.lists, {
        incoming: [request("r1", "incoming", "alice")],
        outgoing: [],
      });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const first = yield* until(chat.contactRequests, (state) => state.loaded);
        expect(first.incoming.map((item) => item.id)).toEqual(["r1"]);

        yield* Ref.update(harness.lists, (all) => ({
          ...all,
          incoming: [request("r2", "incoming", "bob"), ...all.incoming],
        }));
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
        const next = yield* until(chat.contactRequests, (state) => state.incoming.length === 2);
        expect(next.incoming.map((item) => item.id)).toEqual(["r2", "r1"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("adds by query and shows the sent request at once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.contactRequests, (state) => state.loaded);
        const sent = yield* chat.addContact("bob");
        expect(sent.outcome).toBe("sent");
        expect((yield* SubscriptionRef.get(chat.contactRequests)).outgoing).toEqual([
          request("r-bob", "outgoing", "bob"),
        ]);
        const missing = yield* chat.addContact("nobody");
        expect(missing.outcome).toBe("not_found");

        expect((yield* chat.addContact("carol")).outcome).toBe("contact_added");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("answers incoming cards and withdraws outgoing ones", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.lists, {
        incoming: [
          request("r1", "incoming", "alice"),
          request("r2", "incoming", "bob"),
          request("r3", "incoming", "carol"),
        ],
        outgoing: [request("r4", "outgoing", "dave")],
      });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.contactRequests, (state) => state.loaded);
        const contact = yield* chat.acceptContactRequest("r1");
        expect(contact.userId).toBe("alice");
        yield* chat.ignoreContactRequest("r2");
        yield* chat.blockContactRequest("r3");
        yield* chat.withdrawContactRequest("r4");
        expect(yield* SubscriptionRef.get(chat.contactRequests)).toMatchObject({
          incoming: [],
          outgoing: [],
        });
        expect(yield* SubscriptionRef.get(harness.calls)).toEqual(
          expect.arrayContaining(["accept:r1", "ignore:r2", "block:r3", "withdraw:r4"]),
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("drops a card answered elsewhere when acting on it fails as gone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.lists, {
        incoming: [request("r1", "incoming", "alice")],
        outgoing: [],
      });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.contactRequests, (state) => state.loaded);
        harness.gone.add("r1");
        const failed = yield* Effect.flip(chat.acceptContactRequest("r1"));
        expect(RelayChatConversations.chatFailure(failed)).toBe("invite_unavailable");
        expect((yield* SubscriptionRef.get(chat.contactRequests)).incoming).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("clears requests when messages are turned off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.lists, {
        incoming: [request("r1", "incoming", "alice")],
        outgoing: [],
      });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.contactRequests, (state) => state.incoming.length === 1);
        yield* SubscriptionRef.update(harness.preferences, (state) => ({
          ...state,
          enabled: false,
        }));
        const cleared = yield* until(chat.contactRequests, (state) => !state.loaded);
        expect(cleared.incoming).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("re-reads conversations when a request makes or blocks a contact (R170)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.lists, {
        incoming: [request("r1", "incoming", "alice"), request("r2", "incoming", "bob")],
        outgoing: [],
      });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.contactRequests, (state) => state.loaded);
        const lists = (all: ReadonlyArray<string>) => all.filter((call) => call === "list").length;
        // Existing direct conversations change canSend: the list is read again each time.
        for (const act of [
          chat.acceptContactRequest("r1").pipe(Effect.asVoid),
          chat.blockContactRequest("r2"),
          chat.addContact("carol").pipe(Effect.asVoid),
        ]) {
          const before = lists(yield* SubscriptionRef.get(harness.calls));
          yield* act;
          yield* until(harness.calls, (all) => lists(all) > before);
        }
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
