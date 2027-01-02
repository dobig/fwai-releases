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

import {
  RelayClientSyncClosedError,
  type RelayClientMessageResult,
  type RelayClientReceive,
  type RelayClientSyncRequest,
  type RelayClientSyncResponse,
} from "@t3tools/contracts/fwai/relayApi";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import { FWAI_FEATURE_STAGES } from "@t3tools/shared/fwaiFeatureStages";

import * as RelayChat from "./chat.ts";
import * as FwaiClientSync from "./fwaiSync/clientSyncService.ts";
import * as ManagedRelay from "./managedRelay.ts";
import type * as RelaySharedThreads from "./sharedThreads.ts";
import { RelaySharedThreads as RelaySharedThreadsService } from "./sharedThreads.ts";
import { CLIENT_SYNC_DEV_ONLY } from "./testkit/fwaiFeatureStages.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { credentialMissingError } from "../connection/errors.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

type Gate = Option.Option<Deferred.Deferred<void>>;

const makeHarness = Effect.fn("RelayChatTest.makeHarness")(function* (input?: {
  readonly cached?: Record<string, string>;
  readonly relayEnabled?: boolean;
  readonly online?: boolean;
  readonly account?: string | undefined;
  /** Where the build runs; with it the switch is read on the message channel where it is open. */
  readonly sync?: FwaiStage;
  /** The stage table the engine opens by; the default is the shipped one. */
  readonly syncStages?: Readonly<Record<string, FwaiStage>>;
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
  /**
   * How the relay answers on the message channel: `closed` as it declares its 404, `not_found` as
   * a relay without the route (a bare 404), `unsupported` without the topic, `failing` a 500.
   */
  const syncMode = yield* Ref.make<"open" | "closed" | "not_found" | "unsupported" | "failing">(
    "open",
  );
  /** One entry per message channel request that reached the relay. */
  const syncReads = yield* Queue.unbounded<RelayClientSyncRequest>();
  const syncGate = yield* Ref.make<Gate>(Option.none());
  /** The relay's event seq, taken before each read as the relay takes it. */
  const eventSeq = yield* Ref.make(10);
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
  const fakeSyncClient = {
    syncClientMessages: ({ payload }: { readonly payload: RelayClientSyncRequest }) =>
      Effect.gen(function* () {
        yield* Queue.offer(syncReads, payload);
        const mode = yield* Ref.get(syncMode);
        if (mode === "closed") return yield* new RelayClientSyncClosedError({});
        if (mode === "not_found" || mode === "failing") {
          return yield* new ManagedRelay.ManagedRelayRequestFailedError({
            action: "call relay chat",
            cause: null,
            status: mode === "not_found" ? 404 : 500,
          });
        }
        // Operations run before the read, as the relay runs `send` before `have`.
        const results: Array<RelayClientMessageResult> = [];
        for (const raw of payload.send) {
          const sent = raw as { readonly id: string; readonly body: { readonly enabled: boolean } };
          if (mode === "unsupported") {
            results.push({ id: sent.id as RelayClientMessageResult["id"], refused: "unsupported" });
            continue;
          }
          yield* Queue.offer(writes, sent.body.enabled);
          yield* waitOn(writeGate);
          // No conclusion: the client sends it again.
          if (yield* Ref.get(failWrites)) continue;
          yield* Ref.set(relayEnabled, sent.body.enabled);
          results.push({ id: sent.id as RelayClientMessageResult["id"] });
        }
        const seq = yield* Ref.getAndUpdate(eventSeq, (n) => n + 1);
        const preferences = { enabled: yield* Ref.get(relayEnabled), updatedAt: null };
        // Only reads wait at the gate: a write goes out on the other line meanwhile.
        if (payload.send.length === 0) yield* waitOn(syncGate);
        const topics = [...new Set(payload.have.map((item) => item.topic))];
        const receive: Array<RelayClientReceive> = [];
        if (mode === "open") {
          for (const item of payload.have) {
            const pos = JSON.stringify(preferences);
            if (item.topic !== "chat.preferences" || item.pos === pos) continue;
            receive.push({
              topic: item.topic,
              key: item.key,
              pos,
              body: { eventSeq: seq, preferences },
            });
          }
        }
        return {
          results,
          receive,
          unsupported: mode === "unsupported" ? topics : [],
          pending: [],
        } satisfies RelayClientSyncResponse;
      }),
  };
  const relay = {
    chatCall: (call: {
      readonly request: {
        readonly call: (client: never, headers: unknown) => Effect.Effect<unknown, never>;
        readonly group?: string;
      };
    }) =>
      call.request.call(
        (call.request.group === "fwaiClientSync" ? fakeSyncClient : fakeChatClient) as never,
        { authorization: "DPoP t", dpop: "p" },
      ),
  } as unknown as ManagedRelay.ManagedRelayClient["Service"];
  const session = ClientCapabilities.CloudSession.of({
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
  });
  const connectivity = Connectivity.Connectivity.of({
    status: Ref.get(online).pipe(Effect.map((up) => (up ? "online" : "offline"))),
    changes: Stream.empty,
  });
  const layerSync =
    input?.sync === undefined
      ? Layer.empty
      : FwaiClientSync.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
              Layer.succeed(ClientCapabilities.CloudSession, session),
              Layer.succeed(Connectivity.Connectivity, connectivity),
              Layer.succeed(FwaiClientSync.ClientSyncEnvironment, input.sync),
              Layer.succeed(
                FwaiClientSync.ClientSyncFeatureStages,
                input.syncStages ?? FWAI_FEATURE_STAGES,
              ),
            ),
          ),
        );
  const layer = RelayChat.layer.pipe(
    Layer.provideMerge(layerSync),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
        Layer.succeed(RelaySharedThreadsService, {
          chatChanges,
        } as unknown as RelaySharedThreadsService["Service"]),
        Layer.succeed(ClientCapabilities.CloudSession, session),
        Layer.succeed(Connectivity.Connectivity, connectivity),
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
    syncMode,
    syncReads,
    closeSyncReads: closeGate(syncGate),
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

describe("RelayChat preferences on the message channel", () => {
  const idle = Effect.gen(function* () {
    yield* (yield* FwaiClientSync.FwaiClientSync).idle;
  });
  const pushed = (eventSeq: number, enabled: boolean, pushPreview = true) =>
    ({
      type: "chat-preferences",
      v: 1,
      eventSeq,
      preferences: { enabled, updatedAt: null, pushPreview },
    }) satisfies RelaySharedThreads.ChatChange;

  it.effect("applies the read, and not a push older than it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev", relayEnabled: true });
      yield* Effect.gen(function* () {
        expect(yield* loaded).toMatchObject({ enabled: true, ready: true });
        expect(yield* Queue.size(harness.syncReads)).toBeGreaterThan(0);
        expect(yield* Queue.size(harness.reads)).toBe(0);

        // Sent before the read took its event seq, arriving after it.
        yield* PubSub.publish(harness.chatChanges, pushed(5, false));
        yield* PubSub.publish(harness.chatChanges, pushed(50, true, false));
        yield* preferencesWhere((state) => !state.pushPreview);
        expect(harness.storeWrites).toEqual(["fwai.chat.enabled.usr_me=1"]);
        expect(yield* Queue.size(harness.reads)).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "reads the old way when the switch is closed, the relay has no route, or no topic",
    () =>
      Effect.gen(function* () {
        for (const [switchOpen, mode] of [
          [false, "open"],
          [true, "closed"],
          [true, "not_found"],
          [true, "unsupported"],
        ] as const) {
          const harness = yield* makeHarness({
            sync: "prod",
            ...(switchOpen ? {} : { syncStages: CLIENT_SYNC_DEV_ONLY }),
            relayEnabled: true,
          });
          yield* Ref.set(harness.syncMode, mode);
          yield* Effect.gen(function* () {
            expect(yield* loaded).toMatchObject({ enabled: true, ready: true });
            expect(yield* Queue.take(harness.reads)).toBe(true);
            expect((yield* Queue.size(harness.syncReads)) > 0).toBe(switchOpen);
          }).pipe(Effect.provide(harness.layer));
        }
      }),
  );

  it.effect("ends ready with the error when the first read fails and nothing is cached", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Ref.set(harness.syncMode, "failing");
      yield* Effect.gen(function* () {
        const state = yield* preferencesWhere((state) => state.ready);
        expect(state).toMatchObject({ loaded: false, enabled: false });
        expect(Option.isSome(state.error)).toBe(true);
        expect(yield* Queue.size(harness.reads)).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "an old read that crossed a write made on the channel never brings the old value back",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ sync: "dev", relayEnabled: true });
        // An older relay: the switch is read, and written, the old way.
        yield* Ref.set(harness.syncMode, "unsupported");
        yield* Effect.gen(function* () {
          const chat = yield* service;
          yield* loaded;
          yield* idle;
          yield* Queue.clear(harness.reads);
          const release = yield* harness.closeReads;
          yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
          expect(yield* Queue.take(harness.reads)).toBe(true);
          yield* chat.setEnabled(false);
          expect(yield* Queue.take(harness.writes)).toBe(false);
          yield* Deferred.succeed(release, undefined);
          yield* idle;
          expect(yield* current).toMatchObject({ enabled: false, saving: false });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("drops a read that crossed a write, so the older value never comes back", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* loaded;
        yield* idle;
        yield* Queue.clear(harness.syncReads);

        // Another device turned it on; the read that brings that is held while this one turns
        // it off.
        yield* Ref.set(harness.relayEnabled, true);
        const release = yield* harness.closeSyncReads;
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
        yield* Queue.take(harness.syncReads);
        yield* chat.setEnabled(false);
        yield* Deferred.succeed(release, undefined);
        yield* idle;
        expect(yield* current).toMatchObject({ enabled: false, loaded: true });
        expect(harness.storeWrites).toEqual(["fwai.chat.enabled.usr_me=0"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
