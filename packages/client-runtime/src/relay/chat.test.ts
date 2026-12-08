import { ChatConversationId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChat from "./chat.ts";
import * as ManagedRelay from "./managedRelay.ts";
import type * as RelaySharedThreads from "./sharedThreads.ts";
import { RelaySharedThreads as RelaySharedThreadsService } from "./sharedThreads.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { credentialMissingError } from "../connection/errors.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

type Gate = Option.Option<Deferred.Deferred<void>>;

const makeHarness = Effect.fn("RelayChatTest.makeHarness")(function* (input?: {
  readonly cached?: Record<string, string>;
  readonly relayEnabled?: boolean;
  readonly online?: boolean;
  readonly account?: string | undefined;
}) {
  /** The switch as the relay stores it, shared by every device of the account. */
  const relayEnabled = yield* Ref.make(input?.relayEnabled ?? false);
  const failReads = yield* Ref.make(false);
  const failWrites = yield* Ref.make(false);
  const online = yield* Ref.make(input?.online ?? true);
  const account = yield* Ref.make<string | undefined>(
    input && "account" in input ? input.account : "usr_me",
  );
  /** A request waits on its gate, when set, after it has read or written the relay's value. */
  const readGate = yield* Ref.make<Gate>(Option.none());
  const writeGate = yield* Ref.make<Gate>(Option.none());
  /** One entry per `GET /v1/chat/preferences` and `PUT` that reached the relay. */
  const reads = yield* Queue.unbounded<boolean>();
  const writes = yield* Queue.unbounded<boolean>();
  const chatChanges = yield* PubSub.unbounded<RelaySharedThreads.ChatChange>();
  const stored = new Map(Object.entries(input?.cached ?? {}));
  const storeWrites: Array<string> = [];
  const waitOn = (gate: Ref.Ref<Gate>) =>
    Ref.get(gate).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: Deferred.await })),
    );
  const fakeChatClient = {
    getChatPreferences: () =>
      Effect.gen(function* () {
        const enabled = yield* Ref.get(relayEnabled);
        yield* Queue.offer(reads, enabled);
        yield* waitOn(readGate);
        if (yield* Ref.get(failReads)) {
          return yield* new ManagedRelay.ManagedRelayRequestFailedError({
            action: "call relay chat",
            cause: null,
            status: 500,
          });
        }
        return { enabled, updatedAt: null };
      }),
    setChatPreferences: ({ payload }: { readonly payload: { readonly enabled: boolean } }) =>
      Effect.gen(function* () {
        yield* Queue.offer(writes, payload.enabled);
        yield* waitOn(writeGate);
        if (yield* Ref.get(failWrites)) {
          return yield* new ManagedRelay.ManagedRelayRequestFailedError({
            action: "call relay chat",
            cause: null,
            status: 500,
          });
        }
        yield* Ref.set(relayEnabled, payload.enabled);
        return { enabled: payload.enabled, updatedAt: "2026-12-05T00:00:00.000Z" };
      }),
  };
  const relay = {
    chatCall: (call: {
      readonly request: {
        readonly call: (client: never, headers: unknown) => Effect.Effect<unknown, never>;
      };
    }) => call.request.call(fakeChatClient as never, { authorization: "DPoP t", dpop: "p" }),
  } as unknown as ManagedRelay.ManagedRelayClient["Service"];
  const layer = RelayChat.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
        Layer.succeed(RelaySharedThreadsService, {
          chatChanges,
        } as unknown as RelaySharedThreadsService["Service"]),
        Layer.succeed(
          ClientCapabilities.CloudSession,
          ClientCapabilities.CloudSession.of({
            identity: Ref.get(account).pipe(
              Effect.map((accountId) =>
                accountId === undefined ? Option.none() : Option.some({ accountId }),
              ),
            ),
            clerkToken: Ref.get(account).pipe(
              Effect.flatMap((accountId) =>
                accountId === undefined
                  ? Effect.fail(credentialMissingError("relay"))
                  : Effect.succeed(`token-${accountId}`),
              ),
            ),
          }),
        ),
        Layer.succeed(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: Ref.get(online).pipe(Effect.map((up) => (up ? "online" : "offline"))),
            changes: Stream.empty,
          }),
        ),
        Layer.succeed(RelayChat.ChatPreferencesCache, {
          getItem: (key) => stored.get(key) ?? null,
          setItem: (key, value) => {
            storeWrites.push(`${key}=${value}`);
            stored.set(key, value);
          },
        }),
      ),
    ),
  );
  const closeGate = (gate: Ref.Ref<Gate>) =>
    Deferred.make<void>().pipe(Effect.tap((deferred) => Ref.set(gate, Option.some(deferred))));
  return {
    layer,
    relayEnabled,
    failReads,
    failWrites,
    online,
    account,
    reads,
    writes,
    chatChanges,
    stored,
    storeWrites,
    closeReads: closeGate(readGate),
    closeWrites: closeGate(writeGate),
  };
});

const service = RelayChat.RelayChat.pipe(Effect.map((chat) => chat));
const current = service.pipe(Effect.flatMap((chat) => SubscriptionRef.get(chat.preferences)));

/** Waits until the switch state matches, without polling. */
const preferencesWhere = (predicate: (state: RelayChat.RelayChatPreferencesState) => boolean) =>
  service.pipe(
    Effect.flatMap((chat) =>
      SubscriptionRef.changes(chat.preferences).pipe(Stream.filter(predicate), Stream.runHead),
    ),
    Effect.map(Option.getOrThrow),
  );
const loaded = preferencesWhere((state) => state.loaded);

const catchUp = (
  reason: "opened" | "woke",
  socketOpen: boolean,
): RelaySharedThreads.ChatChange => ({ type: "catch-up", reason, socketOpen });

describe("RelayChat preferences", () => {
  it.effect("is off until the relay says otherwise", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const state = yield* loaded;
        expect(state).toMatchObject({ enabled: false, ready: true, signedIn: true });
        expect(harness.stored.get("fwai.chat.enabled.usr_me")).toBe("0");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("shows the cached value at once, then the relay's", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        cached: { "fwai.chat.enabled.usr_me": "1" },
        relayEnabled: false,
      });
      yield* Effect.gen(function* () {
        const first = yield* current;
        expect(first).toMatchObject({ enabled: true, loaded: false, ready: true });
        expect((yield* loaded).enabled).toBe(false);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("is not ready while the first read is out and nothing is cached", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const release = yield* harness.closeReads;
      yield* Effect.gen(function* () {
        yield* Queue.take(harness.reads);
        expect(yield* current).toMatchObject({ ready: false, enabled: false });
        yield* Deferred.succeed(release, undefined);
        yield* preferencesWhere((state) => state.ready);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("is ready and off when signed out, offline without a cache, or the read fails", () =>
    Effect.gen(function* () {
      const signedOut = yield* makeHarness({ account: undefined });
      yield* preferencesWhere((state) => state.ready && !state.signedIn && !state.enabled).pipe(
        Effect.provide(signedOut.layer),
      );

      const offline = yield* makeHarness({ online: false });
      yield* Effect.gen(function* () {
        yield* (yield* service).refreshPreferences;
        expect(yield* current).toMatchObject({ ready: true, loaded: false, enabled: false });
        expect(yield* Queue.size(offline.reads)).toBe(0);
      }).pipe(Effect.provide(offline.layer));

      const failing = yield* makeHarness();
      yield* Ref.set(failing.failReads, true);
      yield* Effect.gen(function* () {
        const state = yield* preferencesWhere((state) => state.ready);
        expect(state).toMatchObject({ loaded: false, enabled: false });
        expect(Option.isSome(state.error)).toBe(true);
      }).pipe(Effect.provide(failing.layer));
    }),
  );

  it.effect("shows a new value only after the relay stored it, and caches it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* loaded;
        const release = yield* harness.closeWrites;
        const write = yield* chat.setEnabled(true).pipe(Effect.forkChild);
        yield* Queue.take(harness.writes);
        expect(yield* current).toMatchObject({ enabled: false, saving: true });

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(write);
        expect(yield* current).toMatchObject({ enabled: true, saving: false });
        expect(harness.stored.get("fwai.chat.enabled.usr_me")).toBe("1");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the previous value when the relay refuses the change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* loaded;
        yield* Ref.set(harness.failWrites, true);
        const result = yield* Effect.result((yield* service).setEnabled(true));
        expect(result._tag).toBe("Failure");
        expect(yield* current).toMatchObject({ enabled: false, saving: false });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("drops a read that overlapped a write, so the old value never comes back", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* loaded;
        yield* Queue.take(harness.reads);

        // A read of the old value is still out when the write lands.
        const releaseRead = yield* harness.closeReads;
        const read = yield* chat.refreshPreferences.pipe(Effect.forkChild);
        expect(yield* Queue.take(harness.reads)).toBe(false);
        yield* chat.setEnabled(true);
        yield* Deferred.succeed(releaseRead, undefined);
        yield* Fiber.join(read);
        expect((yield* current).enabled).toBe(true);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("does not read while a write is out", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* loaded;
        yield* Queue.take(harness.reads);
        const release = yield* harness.closeWrites;
        const write = yield* chat.setEnabled(true).pipe(Effect.forkChild);
        yield* Queue.take(harness.writes);
        yield* chat.refreshPreferences;
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
        expect(yield* Queue.size(harness.reads)).toBe(0);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(write);
        expect((yield* current).enabled).toBe(true);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("stops saving when a write is interrupted", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* loaded;
        yield* harness.closeWrites;
        const write = yield* (yield* service).setEnabled(true).pipe(Effect.forkChild);
        yield* Queue.take(harness.writes);
        expect((yield* current).saving).toBe(true);
        yield* Fiber.interrupt(write);
        expect(yield* current).toMatchObject({ saving: false, enabled: false });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps a write's answer away from an account that signed in meanwhile", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: { "fwai.chat.enabled.usr_other": "0" } });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* loaded;
        const release = yield* harness.closeWrites;
        const write = yield* chat.setEnabled(true).pipe(Effect.forkChild);
        yield* Queue.take(harness.writes);

        yield* Ref.set(harness.account, "usr_other");
        yield* PubSub.publish(harness.chatChanges, catchUp("opened", false));
        yield* preferencesWhere((state) => state.loaded);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(write);

        expect(yield* current).toMatchObject({ enabled: false, saving: false });
        expect(harness.stored.get("fwai.chat.enabled.usr_other")).toBe("0");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("follows another device on an account hint, not on conversation hints", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* loaded;
        yield* Queue.take(harness.reads);

        // Another device turned it on.
        yield* Ref.set(harness.relayEnabled, true);
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-changed",
          conversationId: ChatConversationId.make("conv-1"),
          seq: 3,
        });
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
        expect(yield* Queue.take(harness.reads)).toBe(true);
        yield* preferencesWhere((state) => state.enabled);
        expect(yield* Queue.size(harness.reads)).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("catches up when the push channel opens, or the app comes back to a closed one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* loaded;
        yield* Queue.take(harness.reads);

        // Off and the channel stayed open: nothing can have been missed.
        yield* PubSub.publish(harness.chatChanges, catchUp("woke", true));
        yield* PubSub.publish(harness.chatChanges, catchUp("woke", false));
        expect(yield* Queue.take(harness.reads)).toBe(false);
        yield* PubSub.publish(harness.chatChanges, catchUp("opened", true));
        expect(yield* Queue.take(harness.reads)).toBe(false);
        expect(yield* Queue.size(harness.reads)).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("writes the cache only when the value changes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* loaded;
        yield* chat.refreshPreferences;
        yield* chat.refreshPreferences;
        expect(harness.storeWrites).toEqual(["fwai.chat.enabled.usr_me=0"]);
        yield* chat.setEnabled(true);
        yield* chat.refreshPreferences;
        expect(harness.storeWrites).toEqual([
          "fwai.chat.enabled.usr_me=0",
          "fwai.chat.enabled.usr_me=1",
        ]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("starts another account from its own cached value", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ relayEnabled: true });
      yield* Effect.gen(function* () {
        yield* preferencesWhere((state) => state.loaded && state.enabled);
        yield* Ref.set(harness.account, "usr_other");
        yield* Ref.set(harness.relayEnabled, false);
        yield* PubSub.publish(harness.chatChanges, catchUp("opened", false));
        const state = yield* preferencesWhere((state) => state.loaded && !state.enabled);
        expect(state.enabled).toBe(false);
        expect(harness.stored.get("fwai.chat.enabled.usr_other")).toBe("0");

        yield* Ref.set(harness.account, undefined);
        yield* PubSub.publish(harness.chatChanges, catchUp("opened", false));
        yield* preferencesWhere((state) => !state.signedIn && state.ready && !state.enabled);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
