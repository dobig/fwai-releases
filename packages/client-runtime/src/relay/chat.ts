import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ChatPreferences, RelayChatPreferencesUpdate } from "@t3tools/contracts";

import * as FwaiChatRelay from "./fwaiChatRelay.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as RelaySharedThreads from "./sharedThreads.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import type { ConnectionAttemptError } from "../connection/model.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

export interface RelayChatPreferencesState {
  /** The "messages and group chats" switch as the UI shows it; off by default. */
  readonly enabled: boolean;
  /** The relay has answered for the signed-in account; until then `enabled` is the cached value. */
  readonly loaded: boolean;
  /**
   * `enabled` is as good as it gets for now: the relay answered, a cached value exists, or there
   * is nothing to wait for (signed out, offline, the read failed).
   */
  readonly ready: boolean;
  readonly signedIn: boolean;
  /**
   * The account these values belong to; undefined while signed out. Chat state follows it, so a
   * value read for one account never turns on another's.
   */
  readonly accountId: string | undefined;
  readonly saving: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
  /** Push notifications show the message text; on by default. */
  readonly pushPreview: boolean;
  /** The language push notifications are written in, as a phone last reported it. */
  readonly pushLocale: string | null;
  /** Others can find the account by exact email or username; on by default. */
  readonly discoverable: boolean;
}

export const EMPTY_RELAY_CHAT_PREFERENCES_STATE: RelayChatPreferencesState = {
  pushPreview: true,
  pushLocale: null,
  discoverable: true,
  enabled: false,
  loaded: false,
  ready: false,
  signedIn: false,
  accountId: undefined,
  saving: false,
  error: Option.none(),
};

/** Synchronous key/value storage for the last switch value per account. */
export interface ChatPreferencesStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

function browserStorage(): ChatPreferencesStorage | undefined {
  try {
    return typeof globalThis.localStorage === "undefined" ? undefined : globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function memoryStorage(): ChatPreferencesStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

/**
 * Where the switch is cached so a client offline or still reading shows the last value. Browsers
 * (web, desktop) use localStorage; mobile provides its own storage.
 */
export class ChatPreferencesCache extends Context.Reference<ChatPreferencesStorage>(
  "@t3tools/client-runtime/relay/chat/ChatPreferencesCache",
  { defaultValue: () => browserStorage() ?? memoryStorage() },
) {}

const cacheKey = (accountId: string) => `fwai.chat.enabled.${accountId}`;

/** The switch's last value for `accountId` in `storage`, read synchronously; undefined if none. */
export function cachedChatEnabled(
  storage: ChatPreferencesStorage,
  accountId: string,
): boolean | undefined {
  try {
    const raw = storage.getItem(cacheKey(accountId));
    return raw === null ? undefined : raw === "1";
  } catch {
    return undefined;
  }
}

/**
 * Messages and group chats as this account sees them. For now the per-account switch,
 * read from `GET /v1/chat/preferences` and re-read on `chat-changed` hints without a
 * conversation and on catch-ups, so every device follows a change without polling.
 */
export class RelayChat extends Context.Service<
  RelayChat,
  {
    readonly preferences: SubscriptionRef.SubscriptionRef<RelayChatPreferencesState>;
    readonly refreshPreferences: Effect.Effect<void>;
    /** Shows the new value only once the relay has stored it. */
    readonly setEnabled: (
      enabled: boolean,
    ) => Effect.Effect<void, ManagedRelay.ManagedRelayClientError | ConnectionAttemptError>;
    /** Changes what the update names, like `setEnabled`. */
    readonly update: (
      update: RelayChatPreferencesUpdate,
    ) => Effect.Effect<void, ManagedRelay.ManagedRelayClientError | ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/relay/chat/RelayChat") {}

/** Whether a catch-up can be skipped: nothing was missed while the push channel stayed open. */
function skipsCatchUp(change: RelaySharedThreads.ChatChange, state: RelayChatPreferencesState) {
  return (
    change.type === "catch-up" &&
    change.reason === "woke" &&
    change.socketOpen &&
    state.loaded &&
    !state.enabled
  );
}

/** @public */
export const make = Effect.fn("RelayChat.make")(function* () {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const shared = yield* RelaySharedThreads.RelaySharedThreads;
  const storage = yield* ChatPreferencesCache;
  const preferences = yield* SubscriptionRef.make(EMPTY_RELAY_CHAT_PREFERENCES_STATE);
  const lock = yield* Semaphore.make(1);
  /**
   * Per account: writes in flight, and a count bumped when one starts or ends, so a read that
   * overlapped a write to the same account is never applied.
   */
  const writes = new Map<string, { inFlight: number; generation: number }>();
  const writesOf = (account: string) => {
    const entry = writes.get(account) ?? { inFlight: 0, generation: 0 };
    writes.set(account, entry);
    return entry;
  };
  /** The account `preferences` shows (undefined: signed out); null until the first look. */
  const shownAccount = yield* Ref.make<string | undefined | null>(null);
  /** What the store holds per account, so it is read once and written only on a change. */
  const cached = new Map<string, boolean | undefined>();
  const accountId = session.identity.pipe(
    Effect.map((identity) => Option.getOrUndefined(Option.map(identity, (it) => it.accountId))),
  );

  const readCached = (account: string): boolean | undefined => {
    if (cached.has(account)) return cached.get(account);
    let value: boolean | undefined;
    try {
      const raw = storage.getItem(cacheKey(account));
      value = raw === null ? undefined : raw === "1";
    } catch {
      value = undefined;
    }
    cached.set(account, value);
    return value;
  };
  const writeCached = (account: string, enabled: boolean) => {
    if (readCached(account) === enabled) return;
    cached.set(account, enabled);
    try {
      storage.setItem(cacheKey(account), enabled ? "1" : "0");
    } catch {
      // A full or blocked store only costs the offline value.
    }
  };

  const showCached = Effect.gen(function* () {
    const account = yield* accountId;
    if ((yield* Ref.getAndSet(shownAccount, account)) === account) return;
    const value = account === undefined ? undefined : readCached(account);
    yield* SubscriptionRef.set(preferences, {
      ...EMPTY_RELAY_CHAT_PREFERENCES_STATE,
      enabled: value ?? false,
      ready: account === undefined || value !== undefined,
      signedIn: account !== undefined,
      accountId: account,
    });
  });
  const markReady = (error?: ConnectionAttemptError) =>
    SubscriptionRef.update(preferences, (previous) => ({
      ...previous,
      ready: true,
      ...(error === undefined ? {} : { error: Option.some(error) }),
    }));
  const commit = Effect.fn("RelayChat.commit")(function* (account: string, saved: ChatPreferences) {
    writeCached(account, saved.enabled);
    yield* SubscriptionRef.update(preferences, (previous) => ({
      ...previous,
      enabled: saved.enabled,
      pushPreview: saved.pushPreview ?? true,
      pushLocale: saved.pushLocale ?? null,
      discoverable: saved.discoverable ?? true,
      loaded: true,
      ready: true,
      error: Option.none(),
    }));
  });

  const refreshPreferences = lock
    .withPermits(1)(
      Effect.gen(function* () {
        yield* showCached;
        const account = yield* accountId;
        if (account === undefined) return;
        if ((yield* connectivity.status) === "offline") return yield* markReady();
        const token = yield* Effect.result(session.clerkToken);
        if (token._tag === "Failure") return yield* markReady(token.failure);
        // A write in flight answers for itself; its read would only race it.
        if (writesOf(account).inFlight > 0) return;
        const startedAt = writesOf(account).generation;
        const result = yield* relay
          .chatCall({ clerkToken: token.success, request: FwaiChatRelay.getChatPreferences })
          .pipe(Effect.mapError(mapManagedRelayError), Effect.result);
        if (writesOf(account).generation !== startedAt) return;
        if ((yield* Ref.get(shownAccount)) !== account) return;
        if (result._tag === "Failure") return yield* markReady(result.failure);
        yield* commit(account, result.success);
      }),
    )
    .pipe(Effect.withSpan("RelayChat.refreshPreferences"));

  const update: RelayChat["Service"]["update"] = Effect.fn("RelayChat.update")(function* (changes) {
    const target = yield* accountId;
    const token = yield* session.clerkToken;
    const stillShown = Ref.get(shownAccount).pipe(Effect.map((shown) => shown === target));
    const setSaving = Effect.fn("RelayChat.setSaving")(function* (saving: boolean) {
      if (yield* stillShown) {
        yield* SubscriptionRef.update(preferences, (previous) => ({ ...previous, saving }));
      }
    });
    const own = target === undefined ? undefined : writesOf(target);
    if (own) {
      own.inFlight++;
      own.generation++;
    }
    yield* setSaving(true);
    yield* Effect.gen(function* () {
      const saved = yield* relay.chatCall({
        clerkToken: token,
        request: FwaiChatRelay.setChatPreferences(changes),
      });
      // Signed out or switched accounts meanwhile: the answer belongs to nobody on screen.
      if (target === undefined || (yield* accountId) !== target || !(yield* stillShown)) return;
      yield* commit(target, saved);
    }).pipe(
      Effect.onExit(() =>
        Effect.gen(function* () {
          if (own) {
            own.inFlight--;
            own.generation++;
          }
          yield* setSaving(false);
        }),
      ),
    );
  });

  /** The newest `chat-preferences` event applied, per account; older ones are dropped. */
  const eventSeqs = new Map<string, number>();
  const applyEvent = Effect.fn("RelayChat.applyEvent")(function* (
    eventSeq: number,
    saved: ChatPreferences,
  ) {
    const account = yield* accountId;
    if (account === undefined || (yield* Ref.get(shownAccount)) !== account) return;
    if (eventSeq <= (eventSeqs.get(account) ?? 0)) return;
    eventSeqs.set(account, eventSeq);
    // A write in flight answers for itself.
    if (writesOf(account).inFlight > 0) return;
    writesOf(account).generation++;
    yield* commit(account, saved);
  });

  yield* showCached;
  yield* Stream.fromPubSub(shared.chatChanges).pipe(
    // Only what can change the switch: the old hint without a conversation, the preferences
    // event, and catch-ups. Conversation and contact events never touch it.
    Stream.filter(
      (change) =>
        change.type === "catch-up" ||
        change.type === "chat-preferences" ||
        (change.type === "chat-changed" && change.conversationId === undefined),
    ),
    Stream.runForEach((change) =>
      Effect.gen(function* () {
        if (change.type === "chat-preferences") {
          return yield* applyEvent(change.eventSeq, change.preferences);
        }
        const state = yield* SubscriptionRef.get(preferences);
        if ((yield* accountId) === (yield* Ref.get(shownAccount)) && skipsCatchUp(change, state)) {
          return;
        }
        yield* refreshPreferences;
      }),
    ),
    Effect.forkScoped,
  );
  yield* refreshPreferences.pipe(Effect.forkScoped);

  const setEnabled: RelayChat["Service"]["setEnabled"] = (enabled) => update({ enabled });

  return RelayChat.of({ preferences, refreshPreferences, setEnabled, update });
});

export const layer = Layer.effect(RelayChat, make());
