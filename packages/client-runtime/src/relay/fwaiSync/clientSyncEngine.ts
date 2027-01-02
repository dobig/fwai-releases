import {
  RELAY_CLIENT_SYNC_MAX_HAVE,
  RELAY_CLIENT_SYNC_MAX_SEND,
  RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS,
  RELAY_MESSAGES_MAX_BODY_BYTES,
  RelayClientReceive,
  assertClientOperationType,
  relayMessageJsonBytes,
  withRelaySyncReason,
  type RelayClientHave,
  type RelayClientSyncReason,
  type RelayClientSyncRequest,
  type RelayClientSyncResponse,
  type RelayClientTopicDefinition,
  type RelayMessageTypeDefinition,
} from "@t3tools/contracts/fwai/relayApi";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import { fwaiFeatureOpen } from "@t3tools/shared/fwaiFeatureStages";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

// fwai: the sync engine every client shares on the relay's message channel (docs/fwai/relay-deploy.md,
// "Clients on the message channel"). With nothing registered it never makes a request. Reads and
// operations run on two lines, one request each, so a send never waits on a slow read. No timer
// polls: a line runs when asked, and after a failure retries with a backoff, each operation its own.

/** Request bytes the send line aims to stay under, below the relay's 1 MB body limit. */
const SEND_BYTES = 900 * 1024;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const REFETCH_BASE_MS = 500;
const REFETCH_MAX_MS = 30_000;

export interface TopicRef {
  readonly topic: string;
  readonly key: string;
}

export class ClientSyncTransportFailure extends Schema.TaggedError<ClientSyncTransportFailure>()(
  "ClientSyncTransportFailure",
  {
    /**
     * `not_found`: an older relay, or the entry is closed there; `not_sent`: it never left the
     * device (no sign-in); `failed`: nothing is known.
     */
    reason: Schema.Literals(["not_found", "account_mismatch", "not_sent", "failed"]),
  },
) {}

/** How the engine reaches the relay; a request that fails tells nothing about what was done. */
export type ClientSyncTransport = (
  request: RelayClientSyncRequest,
) => Effect.Effect<RelayClientSyncResponse, ClientSyncTransportFailure>;

/** A `readBack` item as the response that concluded its operation read and applied it. */
export interface ReadBack {
  readonly ref: TopicRef;
  readonly body: unknown;
}

export type OperationOutcome =
  | {
      readonly _tag: "Accepted";
      readonly data?: unknown;
      /** Of its `readBack` items, those its concluding response read and applied. */
      readonly readBack?: ReadonlyArray<ReadBack>;
    }
  /** `data`: the relay's short reason, if it gave one; an old endpoint's own failure. */
  | { readonly _tag: "Refused"; readonly code: string; readonly data?: unknown }
  /** Sent without an answer before the old endpoint took over: it may or may not have run. */
  | { readonly _tag: "Unknown" }
  /** Not sent: there was no network. */
  | { readonly _tag: "Offline" }
  /** Never sent, and a newer operation of the same key took its place. */
  | { readonly _tag: "Replaced" }
  /** The account changed first; it is never sent for the new one. */
  | { readonly _tag: "Dropped" }
  /** Taken back by the feature (`withdraw`, or `stillWanted` said no) before it went out again. */
  | { readonly _tag: "Withdrawn" };

export interface ClientTopicHandler<B = unknown, P = unknown> {
  readonly definition: RelayClientTopicDefinition<B, P>;
  /** Applied in this order within one response, lowest first. */
  readonly order?: number;
  /**
   * A whole topic whose reads overlap local changes is still applied and merged by the feature,
   * then read again, instead of being dropped.
   */
  readonly mergeWhenChanged?: boolean;
  /** Incremental topics: the position the feature's own store holds. */
  readonly position?: (key: string) => Effect.Effect<P | undefined>;
  /** Writes what a read brought; returns other topic items it changed too. */
  readonly apply: (input: {
    readonly key: string;
    readonly body: B;
    readonly pos: P | undefined;
  }) => Effect.Effect<ReadonlyArray<TopicRef> | void>;
  /**
   * No access, or no longer there: stop syncing it. Never deletes local history. Returns other
   * topic items it changed too.
   */
  readonly gone: (key: string) => Effect.Effect<ReadonlyArray<TopicRef> | void>;
  /** A read of it failed; it is asked for again after a backoff. */
  readonly failed?: (key: string) => Effect.Effect<void>;
  /** This relay does not serve the topic (404, `unsupported`, switch closed): read the old way. */
  readonly legacy: (key: string) => Effect.Effect<void>;
}

export interface ClientOperationHandler<B = unknown> {
  readonly definition: RelayMessageTypeDefinition<B>;
  /** Seconds it may wait for an answer; online operations get 60. */
  readonly ttlSeconds?: number;
  /** Topic items to read back in the same request. */
  readonly affects?: (body: B) => ReadonlyArray<TopicRef>;
  /**
   * Of `affects`, those read back in its request even when nothing follows them, for a caller
   * that answers with what changed; followed only for that request.
   */
  readonly readBack?: (body: B) => ReadonlyArray<TopicRef>;
  /** An operation never sent may be replaced by a newer one of its key. */
  readonly replaceUnsent?: boolean;
  /** Both paths dedupe it by the same id of its own, so the old one may take it after any send. */
  readonly legacyAfterUnknown?: boolean;
  /**
   * Waits for the network instead of being refused offline (chat messages): while the device is
   * offline nothing is sent, and the next wake sends it.
   */
  readonly queueOffline?: boolean;
  /**
   * Asked before each send; false withdraws it. A feature whose operations another tab or window
   * may take back reads its own record here.
   */
  readonly stillWanted?: (input: {
    readonly id: string;
    readonly key: string;
    readonly body: B;
  }) => Effect.Effect<boolean>;
  /** Told each time it leaves the device, before the request goes. */
  readonly attempted?: (id: string) => Effect.Effect<void>;
  /** Told when a send ended without an answer; it goes out again later. */
  readonly unanswered?: (id: string) => Effect.Effect<void>;
  /** The old endpoint, for a relay that does not serve the type. */
  readonly legacy: (input: {
    readonly key: string;
    readonly body: B;
  }) => Effect.Effect<OperationOutcome>;
}

export const topicHandler = <B, P>(
  handler: ClientTopicHandler<B, P>,
): ClientTopicHandler<unknown, unknown> =>
  handler as unknown as ClientTopicHandler<unknown, unknown>;
export const operationHandler = <B>(handler: ClientOperationHandler<B>): ClientOperationHandler =>
  handler as unknown as ClientOperationHandler;

export interface ClientSyncEngineOptions {
  readonly transport: ClientSyncTransport;
  /** The environment the build names; the engine is used only where `clientSync` is open. */
  readonly environment: FwaiStage;
  /** The stage table; tests bring their own to keep `clientSync` closed. */
  readonly stages?: Readonly<Record<string, FwaiStage>>;
  readonly topics?: ReadonlyArray<ClientTopicHandler<unknown, unknown>>;
  readonly operations?: ReadonlyArray<ClientOperationHandler<unknown>>;
  /** Whether there is a network now; an operation is never queued without one. */
  readonly online?: Effect.Effect<boolean>;
}

export type ClientSyncWake = "start" | "foreground" | "network" | "fallback";

export interface SubmitInput {
  readonly type: string;
  readonly key: string;
  readonly body: unknown;
  /**
   * A stored operation sent again after a restart: the id it went out with (reused only while it
   * has no conclusion) and when its ttl started.
   */
  readonly resume?: { readonly id: string; readonly createdAt: number };
}

export interface ClientSyncEngine {
  /** Whether `clientSync` is open where this build runs; closed, features keep the old reads. */
  readonly open: boolean;
  /** Topics a feature registers after the engine is made; each topic once. */
  readonly register: (handlers: ReadonlyArray<ClientTopicHandler<unknown, unknown>>) => void;
  /** Operation types a feature registers after the engine is made; each type once. */
  readonly registerOperations: (handlers: ReadonlyArray<ClientOperationHandler<unknown>>) => void;
  /** The signed-in account, or null. A change drops everything the old one had. */
  readonly setAccount: (account: string | null) => Effect.Effect<void>;
  readonly follow: (ref: TopicRef) => Effect.Effect<void>;
  readonly unfollow: (ref: TopicRef) => Effect.Effect<void>;
  /**
   * Queues one operation; once queued, the returned effect waits for its outcome. Dies on a type
   * not registered, or a body that fails its schema or is over `RELAY_MESSAGES_MAX_BODY_BYTES`:
   * features check those first.
   */
  readonly submit: (input: SubmitInput) => Effect.Effect<Effect.Effect<OperationOutcome>>;
  /** Sends one operation and waits for its outcome. */
  readonly send: (input: SubmitInput) => Effect.Effect<OperationOutcome>;
  /**
   * Takes back a queued operation that is not out now; its outcome is `Withdrawn`. False when it
   * is out (its answer still comes) or no longer queued.
   */
  readonly withdraw: (id: string) => Effect.Effect<boolean>;
  /** App start, foreground, network back or the fallback timer: read everything followed. */
  readonly wake: (reason: ClientSyncWake) => Effect.Effect<void>;
  /**
   * A network notice that changes nothing (a repeat, or unknown and online): failed reads and
   * operations waiting for a retry go now. Reads nothing else, and nothing the old way.
   */
  readonly retry: Effect.Effect<void>;
  /** The push channel (re)connected: try the relay again after a 404, and read everything. */
  readonly pushConnected: Effect.Effect<void>;
  /** A push that only says a topic changed. */
  readonly hint: (ref: TopicRef) => Effect.Effect<void>;
  /** A push carrying content with a version the feature compares; applied in order with reads. */
  readonly push: (ref: TopicRef, apply: Effect.Effect<void>) => Effect.Effect<void>;
  /**
   * Waits until a followed item has nothing to read now (read, failed and waiting for its retry,
   * or read the old way), never for other features' reads or operations.
   */
  readonly awaitRead: (ref: TopicRef) => Effect.Effect<void>;
  /** Asks for one followed item now and waits for that read alone (`awaitRead`). */
  readonly readNow: (ref: TopicRef) => Effect.Effect<void>;
  /** Resolves when neither line has work it could do now and no request is out (tests drain on it). */
  readonly idle: Effect.Effect<void>;
}

interface ItemState {
  readonly ref: TopicRef;
  /** Whole topics: the relay's digest of the content the last read wrote, if unchanged since. */
  pos: unknown;
  /** Local only: grows on every change, so an older read never overwrites newer content. */
  counter: number;
  /** Content writes: pushes, the old endpoints and applied reads. */
  writes: number;
  inFlight: number;
  /** Incremental pushes that came during a request, applied in order once it ends. */
  buffered: Array<{ readonly generation: number; readonly apply: Effect.Effect<void> }>;
  flushing: boolean;
  dirty: boolean;
  notBefore: number;
  failures: number;
  refetches: number;
  /** Not followed: kept only while requests read it back (`holds`), then dropped. */
  once: boolean;
  /** Requests out that read it back for their operations. */
  holds: number;
}

interface PendingOperation {
  readonly id: string;
  readonly type: string;
  readonly key: string;
  readonly body: unknown;
  readonly createdAt: number;
  readonly ttlSeconds: number;
  readonly handler: ClientOperationHandler;
  readonly outcome: Deferred.Deferred<OperationOutcome>;
  sends: number;
  /** Sent at least once without a conclusion (a 404 or `unsupported` does not count). */
  inconclusive: boolean;
  inFlight: boolean;
  /** Unanswered the old way: it, and its key behind it, go again at this time (0: now). */
  retryAt: number;
  legacyFailures: number;
  /** Sent on the channel without a conclusion: it, and its key behind it, wait until then. */
  notBefore: number;
  /** Channel sends in a row that ended without a conclusion. */
  failures: number;
}

interface LineState {
  readonly busy: boolean;
  readonly kicked: boolean;
}

const refId = (ref: TopicRef) => JSON.stringify([ref.topic, ref.key]);
const backoff = (failures: number, base: number, max: number) =>
  failures <= 0 ? 0 : Math.min(base * 2 ** (failures - 1), max);
const decodeReceive = Schema.decodeUnknownOption(RelayClientReceive);

export const make = Effect.fn("ClientSyncEngine.make")(function* (
  options: ClientSyncEngineOptions,
) {
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const now = Clock.currentTimeMillis;
  const online = options.online ?? Effect.succeed(true);
  const open = fwaiFeatureOpen("clientSync", options.environment, options.stages);

  const topics = new Map<string, ClientTopicHandler<unknown, unknown>>();
  const topicBodyDecoders = new Map<string, (input: unknown) => Option.Option<unknown>>();
  const topicPosDecoders = new Map<string, (input: unknown) => Option.Option<unknown>>();
  const register = (handlers: ReadonlyArray<ClientTopicHandler<unknown, unknown>>) => {
    for (const handler of handlers) {
      if (topics.has(handler.definition.topic)) {
        throw new Error(`Client topic ${handler.definition.topic} is registered twice`);
      }
      topics.set(handler.definition.topic, handler);
      topicBodyDecoders.set(
        handler.definition.topic,
        Schema.decodeUnknownOption(handler.definition.body),
      );
      if (handler.definition.pos !== undefined) {
        topicPosDecoders.set(
          handler.definition.topic,
          Schema.decodeUnknownOption(handler.definition.pos),
        );
      }
    }
  };
  register(options.topics ?? []);
  const operations = new Map<string, ClientOperationHandler<unknown>>();
  const bodyDecoders = new Map<string, (input: unknown) => Option.Option<unknown>>();
  const registerOperations = (handlers: ReadonlyArray<ClientOperationHandler<unknown>>) => {
    for (const handler of handlers) {
      assertClientOperationType(handler.definition);
      if (operations.has(handler.definition.type)) {
        throw new Error(`Client operation ${handler.definition.type} is registered twice`);
      }
      operations.set(handler.definition.type, handler);
      bodyDecoders.set(
        handler.definition.type,
        Schema.decodeUnknownOption(handler.definition.body),
      );
    }
  };
  registerOperations(options.operations ?? []);

  // Plain state: every change happens on one fiber at a time between yields.
  let account: string | null = null;
  /** Grows with every account change; whatever an older one sent is dropped when it returns. */
  let generation = 0;
  const items = new Map<string, ItemState>();
  let readAll = false;
  /** This run met a 404: everything goes the old way until the push channel reconnects. */
  let fallback = false;
  const unsupportedTopics = new Set<string>();
  const unsupportedTypes = new Set<string>();
  const queue: Array<PendingOperation> = [];
  /** The relay's rate limit (`retryAfter`) is the account's: nothing is sent before it. */
  let rateLimitedUntil = 0;
  /** The last send run found no network: the line waits for a kick instead of running again. */
  let sendHeld = false;

  /**
   * Why each line's next request goes out, for the dev relay's log: kicks add, a request takes.
   * `more` (work the last answer left) is what a request says when nothing else asked for it.
   */
  const readReasons = new Set<RelayClientSyncReason>();
  const sendReasons = new Set<RelayClientSyncReason>();
  const addReason = (reasons: Set<RelayClientSyncReason>, reason: RelayClientSyncReason) => {
    if (reason !== "more") reasons.add(reason);
  };
  const takeReasons = (reasons: Set<RelayClientSyncReason>, retry: boolean) => {
    if (retry) reasons.add("retry");
    const taken = reasons.size === 0 ? (["more"] as const) : [...reasons];
    reasons.clear();
    return taken;
  };

  const lineState: LineState = { busy: false, kicked: false };
  const readLine = yield* SubscriptionRef.make(lineState);
  const sendLine = yield* SubscriptionRef.make(lineState);
  const readKicks = yield* Queue.sliding<void>(1);
  const sendKicks = yield* Queue.sliding<void>(1);
  const kickRead = (reason: RelayClientSyncReason) =>
    Effect.sync(() => addReason(readReasons, reason)).pipe(
      Effect.andThen(SubscriptionRef.update(readLine, (state) => ({ ...state, kicked: true }))),
      Effect.andThen(Queue.offer(readKicks, undefined)),
      Effect.asVoid,
    );
  const kickSend = (reason: RelayClientSyncReason) =>
    Effect.sync(() => addReason(sendReasons, reason)).pipe(
      Effect.andThen(SubscriptionRef.update(sendLine, (state) => ({ ...state, kicked: true }))),
      Effect.andThen(Queue.offer(sendKicks, undefined)),
      Effect.asVoid,
    );
  let readTimer: Fiber.Fiber<void> | undefined;
  let sendTimer: Fiber.Fiber<void> | undefined;
  const schedule = Effect.fn("ClientSyncEngine.schedule")(function* (
    at: number,
    kick: Effect.Effect<void>,
    previous: Fiber.Fiber<void> | undefined,
  ) {
    if (previous !== undefined) yield* Fiber.interrupt(previous);
    // The wait is measured when the timer starts, so time that passed before still counts.
    return yield* now.pipe(
      Effect.flatMap((current) => Effect.sleep(Math.max(0, at - current))),
      Effect.andThen(kick),
      Effect.forkIn(scope, { startImmediately: true }),
    );
  });

  const scheduleRead = Effect.gen(function* () {
    const waiting = lasting().filter(
      (state) => state.dirty && state.notBefore > 0 && !unsupportedTopics.has(state.ref.topic),
    );
    if (waiting.length === 0 || !usable()) return;
    const first = waiting.reduce((a, b) => (b.notBefore < a.notBefore ? b : a));
    readTimer = yield* schedule(
      first.notBefore,
      kickRead(first.failures > 0 ? "retry" : "more"),
      readTimer,
    );
  });
  /**
   * Keys behind an operation that waits to go the old way again, or waits out its own backoff on
   * the channel past `at` (0: any backoff, for checks without a clock).
   */
  const retryingKeys = (at: number) =>
    new Set(
      queue
        .filter((operation) => operation.retryAt > 0 || operation.notBefore > at)
        .map((operation) => operation.key),
    );
  const usable = () => open && !fallback && account !== null;
  /**
   * When `runSend` next sends something, by its own rules for each key: `at` or earlier (now), a
   * later time, or never (undefined). The old way waits only for `retryAt`; the channel for its
   * key's `notBefore` and the rate limit.
   */
  const nextSendAt = (at: number, offline: boolean) => {
    let next: number | undefined;
    const consider = (time: number) => {
      next = next === undefined ? time : Math.min(next, time);
    };
    const channel = usable();
    const legacyKeys = new Set<string>();
    const channelKeys = new Set<string>();
    for (const operation of queue) {
      if (operation.inFlight || (offline && operation.handler.queueOffline === true)) continue;
      if (!channel || unsupportedTypes.has(operation.type)) {
        // The old way stops a key at its first operation that waits.
        if (legacyKeys.has(operation.key)) continue;
        legacyKeys.add(operation.key);
        consider(operation.retryAt);
      } else {
        channelKeys.add(operation.key);
      }
    }
    for (const key of channelKeys) {
      let ready = rateLimitedUntil;
      for (const operation of queue) {
        if (operation.key !== key) continue;
        // Out now, or behind one that goes the old way again: its answer sends the key on.
        if (operation.inFlight || operation.retryAt > 0) {
          ready = Number.POSITIVE_INFINITY;
          break;
        }
        ready = Math.max(ready, operation.notBefore);
      }
      if (ready !== Number.POSITIVE_INFINITY) consider(ready);
    }
    return next;
  };
  /** Whether the send line runs again at once; set with its timer after every run. */
  let sendAgain = false;
  /** Whether the last send run found no network. */
  let sendOffline = false;
  const scheduleSend = Effect.gen(function* () {
    sendAgain = false;
    // Held for the network: the wake that brings it back sends, never a timer.
    if (sendHeld) return;
    const at = yield* now;
    const next = nextSendAt(at, sendOffline);
    if (next === undefined) return;
    if (next <= at) sendAgain = true;
    else sendTimer = yield* schedule(next, kickSend("retry"), sendTimer);
  });
  const topicServed = (topic: string) => usable() && !unsupportedTopics.has(topic);

  const change = (state: ItemState) => {
    state.counter += 1;
    state.pos = undefined;
  };
  const wrote = (state: ItemState) => {
    change(state);
    state.writes += 1;
  };
  const itemOf = (ref: TopicRef) => items.get(refId(ref));
  const newItem = (ref: TopicRef, once: boolean): ItemState => ({
    ref,
    pos: undefined,
    counter: 0,
    writes: 0,
    inFlight: 0,
    buffered: [],
    flushing: false,
    dirty: !once,
    notBefore: 0,
    failures: 0,
    refetches: 0,
    once,
    holds: 0,
  });
  /** What is followed: an operation's one-off read-back is never read on its own. */
  const lasting = () => [...items.values()].filter((state) => !state.once);
  /** Still the follow a request was sent for: an unfollow and a new follow make a new one. */
  const followed = (state: ItemState) => items.get(refId(state.ref)) === state;

  /** Reads followed items the old way, when the relay does not serve their topic. */
  const readLegacy = (refs: ReadonlyArray<TopicRef>) =>
    Effect.forEach(
      refs,
      (ref) => {
        const handler = topics.get(ref.topic);
        if (handler === undefined) return Effect.void;
        // It writes content too, so a read of the relay that left before it no longer applies.
        return handler.legacy(ref.key).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const state = itemOf(ref);
              if (state !== undefined) wrote(state);
            }),
          ),
        );
      },
      { discard: true },
    );

  const notifyFailed = (states: ReadonlyArray<ItemState>) =>
    Effect.forEach(
      states,
      (state) => topics.get(state.ref.topic)?.failed?.(state.ref.key) ?? Effect.void,
      { discard: true },
    );

  /** One at a time and in order; a push that comes meanwhile waits behind the rest. */
  const flushBuffered = Effect.fn("ClientSyncEngine.flushBuffered")(function* (state: ItemState) {
    if (state.inFlight > 0 || state.flushing) return;
    state.flushing = true;
    yield* Effect.gen(function* () {
      for (;;) {
        const next = state.buffered.shift();
        if (next === undefined) return;
        if (next.generation !== generation) continue;
        yield* next.apply.pipe(
          Effect.catchCause(() => Effect.logWarning("A buffered client sync push failed")),
        );
        wrote(state);
      }
    }).pipe(Effect.ensuring(Effect.sync(() => void (state.flushing = false))));
  });

  const haveOf = Effect.fn("ClientSyncEngine.haveOf")(function* (state: ItemState) {
    const handler = topics.get(state.ref.topic)!;
    const pos =
      handler.definition.kind === "whole"
        ? state.pos
        : handler.position === undefined
          ? undefined
          : yield* handler.position(state.ref.key);
    const have: RelayClientHave =
      pos === undefined
        ? { topic: state.ref.topic, key: state.ref.key }
        : { topic: state.ref.topic, key: state.ref.key, pos };
    return have;
  });

  interface Concluded {
    readonly overtaken: ReadonlySet<ItemState>;
    readonly ran: ReadonlyArray<ItemState>;
  }
  const NOTHING_CONCLUDED: Concluded = { overtaken: new Set(), ran: [] };

  interface Judged {
    readonly state: ItemState;
    readonly handler: ClientTopicHandler<unknown, unknown>;
    readonly receive: RelayClientReceive;
    readonly body: unknown;
    readonly pos: unknown;
    readonly refetch: boolean;
    readonly writes: number;
  }

  /**
   * One response's reads. Every item is judged against the counter it had when the request left,
   * before anything is applied; then operations conclude (`conclude`), then reads apply in topic
   * order.
   */
  const applyReads = Effect.fn("ClientSyncEngine.applyReads")(function* (
    response: RelayClientSyncResponse,
    asked: ReadonlyArray<{ readonly state: ItemState; readonly counter: number }>,
    sentGeneration: number,
    /**
     * Concludes the request's operations: `overtaken`, items the old endpoints changed meanwhile;
     * `ran`, one entry per write it counted for an operation that ran, which this response's own
     * reads already show.
     */
    conclude: Effect.Effect<Concluded>,
    /** Filled with each item this response applied, by ref, with the body it applied. */
    applied?: Map<string, unknown>,
  ) {
    const askedById = new Map(asked.map((entry) => [refId(entry.state.ref), entry]));
    const seen = new Set<string>();
    const judged: Array<Judged> = [];
    const failedReads: Array<ItemState> = [];
    const at = yield* now;
    const retryLater = (state: ItemState, failed: boolean) => {
      state.dirty = true;
      if (failed) {
        failedReads.push(state);
        state.failures += 1;
        state.notBefore = at + backoff(state.failures, RETRY_BASE_MS, RETRY_MAX_MS);
      } else {
        state.notBefore = 0;
      }
    };
    const refetch = (state: ItemState) => {
      state.pos = undefined;
      state.dirty = true;
      state.refetches += 1;
      const delay = backoff(state.refetches - 1, REFETCH_BASE_MS, REFETCH_MAX_MS);
      // 0: read again now, not a backoff that waits.
      state.notBefore = delay === 0 ? 0 : at + delay;
    };
    for (const raw of response.receive) {
      const decoded = decodeReceive(raw);
      if (Option.isNone(decoded)) continue;
      const receive = decoded.value;
      const entry = askedById.get(refId(receive));
      if (entry === undefined || !followed(entry.state)) continue;
      seen.add(refId(receive));
      const handler = topics.get(receive.topic)!;
      const changed = entry.state.counter !== entry.counter;
      if (receive.gone === true) {
        if (changed) refetch(entry.state);
        else
          judged.push({
            state: entry.state,
            handler,
            receive,
            body: undefined,
            pos: undefined,
            refetch: false,
            writes: entry.state.writes,
          });
        continue;
      }
      const body = topicBodyDecoders.get(receive.topic)!(receive.body);
      const posDecoder = topicPosDecoders.get(receive.topic);
      const pos =
        posDecoder === undefined ? receive.pos : Option.getOrUndefined(posDecoder(receive.pos));
      if (Option.isNone(body) || (posDecoder !== undefined && pos === undefined)) {
        retryLater(entry.state, true);
        continue;
      }
      if (handler.definition.kind === "whole" && changed) {
        if (handler.mergeWhenChanged === true) {
          judged.push({
            state: entry.state,
            handler,
            receive,
            body: body.value,
            pos,
            refetch: true,
            writes: entry.state.writes,
          });
        } else {
          refetch(entry.state);
        }
        continue;
      }
      judged.push({
        state: entry.state,
        handler,
        receive,
        body: body.value,
        pos,
        refetch: false,
        writes: entry.state.writes,
      });
    }
    const newlyUnsupported = new Set<string>();
    for (const name of response.unsupported) {
      if (!topics.has(name) || unsupportedTopics.has(name)) continue;
      unsupportedTopics.add(name);
      newlyUnsupported.add(name);
      yield* Effect.logInfo("The relay does not serve a client topic", { topic: name });
    }
    const pendingIds = new Set<string>();
    for (const pending of response.pending) {
      const entry = askedById.get(refId(pending));
      if (entry === undefined || !followed(entry.state)) continue;
      pendingIds.add(refId(pending));
      retryLater(entry.state, pending.failed === true);
    }
    // Asked and not answered: no change. For a whole topic changed meanwhile, that says nothing.
    for (const entry of asked) {
      const id = refId(entry.state.ref);
      if (seen.has(id) || pendingIds.has(id) || unsupportedTopics.has(entry.state.ref.topic)) {
        continue;
      }
      if (!followed(entry.state)) continue;
      const handler = topics.get(entry.state.ref.topic)!;
      if (handler.definition.kind === "whole" && entry.state.counter !== entry.counter) {
        refetch(entry.state);
      } else if (!entry.state.dirty) {
        entry.state.failures = 0;
        entry.state.refetches = 0;
      }
    }

    const { overtaken, ran } = yield* conclude;
    const ownWrites = new Map<ItemState, number>();
    for (const state of ran) ownWrites.set(state, (ownWrites.get(state) ?? 0) + 1);
    yield* notifyFailed(failedReads);

    const ordered = judged.slice().sort((a, b) => (a.handler.order ?? 0) - (b.handler.order ?? 0));
    for (const entry of ordered) {
      const { state, handler, receive } = entry;
      // A feature's apply may yield, and the account may change meanwhile.
      if (generation !== sentGeneration) return;
      if (!followed(state)) continue;
      if (overtaken.has(state)) {
        refetch(state);
        continue;
      }
      if (receive.gone === true) {
        items.delete(refId(state.ref));
        const touched = yield* handler.gone(state.ref.key);
        for (const ref of touched ?? []) {
          const other = itemOf(ref);
          if (other !== undefined) change(other);
        }
        continue;
      }
      // Judged before a push, the old endpoints, the other line or an operation it concluded
      // wrote it: this read is older.
      const writtenMeanwhile =
        handler.definition.kind === "whole" &&
        state.writes !== entry.writes + (ownWrites.get(state) ?? 0);
      if (writtenMeanwhile && handler.mergeWhenChanged !== true) {
        refetch(state);
        continue;
      }
      const readAgain = entry.refetch || writtenMeanwhile;
      const touched = yield* handler.apply({
        key: state.ref.key,
        body: entry.body,
        pos: entry.pos,
      });
      state.counter += 1;
      state.writes += 1;
      applied?.set(refId(state.ref), entry.body);
      if (handler.definition.kind === "whole") state.pos = readAgain ? undefined : receive.pos;
      if (readAgain) {
        refetch(state);
      } else if (!pendingIds.has(refId(state.ref))) {
        state.failures = 0;
        state.refetches = 0;
      }
      for (const ref of touched ?? []) {
        const other = itemOf(ref);
        if (other !== undefined && other !== state) change(other);
      }
    }
    if (generation !== sentGeneration) return;
    // Every item of such a topic, including follows made while this request was out.
    const legacy = lasting().filter((state) => newlyUnsupported.has(state.ref.topic));
    yield* readLegacy(legacy.map((state) => state.ref));
    // Either line may leave items to read again; the read line asks for them (or waits).
    if (asked.some((entry) => entry.state.dirty)) yield* kickRead("more");
  });

  /** Marks items as in a request; their buffered pushes apply when it ends, however it ends. */
  const inRequest = <A, E>(
    asked: ReadonlyArray<{ readonly state: ItemState }>,
    effect: Effect.Effect<A, E>,
  ) =>
    Effect.suspend(() => {
      for (const entry of asked) entry.state.inFlight += 1;
      return effect;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          for (const entry of asked) entry.state.inFlight -= 1;
          return Effect.forEach(asked, (entry) => flushBuffered(entry.state), { discard: true });
        }),
      ),
    );

  const enterFallback = Effect.gen(function* () {
    if (fallback) return;
    fallback = true;
    yield* Effect.logInfo("The relay has no client sync entry; using the old endpoints");
    yield* readLegacy(lasting().map((state) => state.ref));
    yield* kickSend("fallback");
  });

  const runRead = Effect.gen(function* () {
    if (!usable()) {
      readReasons.clear();
      return;
    }
    const at = yield* now;
    const all = readAll;
    const candidates = lasting().filter(
      (state) =>
        !unsupportedTopics.has(state.ref.topic) && (all || (state.dirty && state.notBefore <= at)),
    );
    if (candidates.length === 0) {
      readAll = false;
      readReasons.clear();
      return;
    }
    const chosen = candidates.slice(0, RELAY_CLIENT_SYNC_MAX_HAVE);
    const sentGeneration = generation;
    const sentAccount = account!;
    const reasons = takeReasons(
      readReasons,
      chosen.some((state) => state.failures > 0),
    );
    const retryLater = Effect.gen(function* () {
      const failedAt = yield* now;
      for (const state of chosen) {
        state.dirty = true;
        state.failures += 1;
        state.notBefore = failedAt + backoff(state.failures, RETRY_BASE_MS, RETRY_MAX_MS);
      }
      yield* notifyFailed(chosen.filter(followed));
    });
    let done = false;
    // In the request from here: `awaitRead` sees it out before it is no longer dirty.
    yield* inRequest(
      chosen.map((state) => ({ state })),
      Effect.gen(function* () {
        readAll = false;
        for (const state of candidates.slice(RELAY_CLIENT_SYNC_MAX_HAVE)) {
          state.dirty = true;
          state.notBefore = 0;
        }
        const asked: Array<{ readonly state: ItemState; readonly counter: number }> = [];
        const have: Array<RelayClientHave> = [];
        for (const state of chosen) {
          state.dirty = false;
          have.push(yield* haveOf(state));
          asked.push({ state, counter: state.counter });
        }
        yield* Effect.annotateCurrentSpan({ "client_sync.have": have.length });
        const result = yield* Effect.result(
          options.transport(
            withRelaySyncReason(
              options.environment,
              { account: sentAccount, send: [], have },
              reasons,
            ),
          ),
        );
        done = true;
        if (generation !== sentGeneration) return;
        if (result._tag === "Failure") {
          if (result.failure.reason === "not_found") return yield* enterFallback;
          return yield* retryLater;
        }
        yield* applyReads(result.success, asked, sentGeneration, Effect.succeed(NOTHING_CONCLUDED));
      }),
    ).pipe(
      // A transport that died left these items unread: they are asked for again later.
      Effect.onExit((exit) =>
        exit._tag === "Failure" && !done && generation === sentGeneration
          ? retryLater
          : Effect.void,
      ),
    );
  });

  /** Outcomes a response concludes, told once its reads are applied. */
  type Settled = Array<readonly [PendingOperation, OperationOutcome]>;

  const resolve = Effect.fn("ClientSyncEngine.resolve")(function* (
    operation: PendingOperation,
    outcome: OperationOutcome,
    later?: Settled,
  ) {
    const index = queue.indexOf(operation);
    if (index >= 0) queue.splice(index, 1);
    if (later === undefined) yield* Deferred.succeed(operation.outcome, outcome);
    else later.push([operation, outcome]);
  });

  const affected = (operation: PendingOperation) =>
    (operation.handler.affects?.(operation.body) ?? []).flatMap((ref) => {
      const state = itemOf(ref);
      return state === undefined || state.once ? [] : [state];
    });

  /**
   * The old endpoint takes an operation the relay never ran, and only such a one. Either way the
   * old endpoints change the items it affects; those are returned, and whether it ended without an
   * answer (`stalled`): its key sends nothing more this pass. One both paths dedupe stays queued
   * and goes again after a backoff, as on the channel.
   */
  const toLegacy = Effect.fn("ClientSyncEngine.toLegacy")(function* (
    operation: PendingOperation,
    later?: Settled,
  ) {
    const states = affected(operation);
    // The old way waits only for its own `retryAt`.
    operation.notBefore = 0;
    if (operation.inconclusive && operation.handler.legacyAfterUnknown !== true) {
      yield* resolve(operation, { _tag: "Unknown" }, later);
      yield* readLegacy(states.map((state) => state.ref));
      return { states, stalled: false };
    }
    const retries = operation.handler.legacyAfterUnknown === true;
    if (retries) {
      operation.inFlight = true;
      operation.retryAt = 0;
      // It may run: like a channel send, a later one of its key waits for its answer.
      operation.sends += 1;
    } else {
      const index = queue.indexOf(operation);
      if (index >= 0) queue.splice(index, 1);
    }
    const sentGeneration = generation;
    const exit = yield* Effect.exit(
      (operation.handler.attempted?.(operation.id) ?? Effect.void).pipe(
        Effect.andThen(operation.handler.legacy({ key: operation.key, body: operation.body })),
      ),
    ).pipe(Effect.ensuring(Effect.sync(() => void (operation.inFlight = false))));
    for (const state of states) wrote(state);
    // Dropped with its account meanwhile.
    if (retries && generation !== sentGeneration) return { states, stalled: true };
    // An old endpoint that failed may or may not have run it.
    const answered = exit._tag === "Success" && exit.value._tag !== "Unknown";
    if (!answered && retries && queue.includes(operation)) {
      // Its own backoff: other keys go on as they would.
      operation.inconclusive = true;
      operation.legacyFailures += 1;
      operation.retryAt =
        (yield* now) + backoff(operation.legacyFailures, RETRY_BASE_MS, RETRY_MAX_MS);
      if (operation.handler.unanswered !== undefined) {
        yield* operation.handler.unanswered(operation.id);
      }
      return { states, stalled: true };
    }
    const outcome: OperationOutcome = exit._tag === "Success" ? exit.value : { _tag: "Unknown" };
    yield* resolve(operation, outcome, later);
    return { states, stalled: !answered };
  });

  /** Sends each the old way in queue order; a key whose operation went unanswered stops there. */
  const legacyPass = Effect.fn("ClientSyncEngine.legacyPass")(function* (
    operations: ReadonlyArray<PendingOperation>,
  ) {
    const at = yield* now;
    const stopped = new Set<string>();
    for (const operation of operations) {
      if (stopped.has(operation.key) || operation.inFlight || !queue.includes(operation)) continue;
      if (operation.retryAt > at || (yield* toLegacy(operation)).stalled) {
        stopped.add(operation.key);
      }
    }
  });

  /** Never more than its ttl: a clock set back must not send one the relay refuses as invalid. */
  const ttlLeft = (operation: PendingOperation, at: number) =>
    Math.min(
      operation.ttlSeconds,
      Math.max(0, Math.ceil((operation.createdAt + operation.ttlSeconds * 1_000 - at) / 1_000)),
    );

  /**
   * Per key in order; a key whose head went out without a conclusion sends only that head.
   * Offline, operations that wait for the network stay out of it.
   */
  const nextBatch = (offline: boolean, at: number) => {
    const batch: Array<PendingOperation> = [];
    const byKey = new Map<string, Array<PendingOperation>>();
    const retrying = retryingKeys(at);
    for (const operation of queue) {
      if (operation.inFlight) continue;
      if (offline && operation.handler.queueOffline === true) continue;
      // The old way's (a type the relay does not take), or a key waiting for its retry.
      if (unsupportedTypes.has(operation.type) || retrying.has(operation.key)) continue;
      const list = byKey.get(operation.key) ?? [];
      list.push(operation);
      byKey.set(operation.key, list);
    }
    let bytes = 0;
    for (const list of byKey.values()) {
      const head = list[0]!;
      for (const operation of head.sends > 0 ? [head] : list) {
        const size = relayMessageJsonBytes(operation.body);
        if (batch.length >= RELAY_CLIENT_SYNC_MAX_SEND) return batch;
        if (batch.length > 0 && bytes + size > SEND_BYTES) return batch;
        batch.push(operation);
        bytes += size;
      }
    }
    return batch;
  };

  /** Asks each feature that may take an operation back whether it still wants it sent. */
  const withdrawUnwanted = Effect.gen(function* () {
    for (const operation of queue.slice()) {
      const stillWanted = operation.handler.stillWanted;
      if (operation.inFlight || stillWanted === undefined) continue;
      const sentGeneration = generation;
      const wanted = yield* stillWanted({
        id: operation.id,
        key: operation.key,
        body: operation.body,
      });
      if (generation !== sentGeneration) return;
      if (!wanted && queue.includes(operation) && !operation.inFlight) {
        yield* resolve(operation, { _tag: "Withdrawn" });
      }
    }
  });

  const runSend = Effect.gen(function* () {
    sendHeld = false;
    if (queue.length === 0) {
      sendReasons.clear();
      return;
    }
    const offline = !(yield* online);
    sendOffline = offline;
    if (offline) {
      // One never sent is not kept: no network, as `submit` says. Operations that wait for the
      // network go when a wake (the network back) sends them; others go on as before.
      for (const operation of queue.slice()) {
        if (
          !operation.inFlight &&
          operation.sends === 0 &&
          operation.handler.queueOffline !== true
        ) {
          yield* resolve(operation, { _tag: "Offline" });
        }
      }
      if (
        queue.every((operation) => operation.inFlight || operation.handler.queueOffline === true)
      ) {
        sendHeld = true;
        return;
      }
    }
    yield* withdrawUnwanted;
    if (queue.length === 0) return;
    const goesNow = (operation: PendingOperation) =>
      !operation.inFlight && !(offline && operation.handler.queueOffline === true);
    if (!open || fallback || account === null) {
      sendReasons.clear();
      yield* legacyPass(queue.filter(goesNow));
      return;
    }
    yield* legacyPass(
      queue.filter((operation) => goesNow(operation) && unsupportedTypes.has(operation.type)),
    );
    const at = yield* now;
    // `scheduleSend` wakes the line when it ends.
    if (rateLimitedUntil > at) return;
    rateLimitedUntil = 0;
    const batch = nextBatch(offline, at);
    if (batch.length === 0) {
      sendReasons.clear();
      return;
    }
    // Only a key's head waits out a backoff; the rest of its key goes after it, never on a timer.
    const batchKeys = new Set(batch.map((operation) => operation.key));
    for (const operation of queue) {
      if (batchKeys.has(operation.key)) operation.notBefore = 0;
    }
    const affectedStates = new Map<string, ItemState>();
    for (const operation of batch) {
      operation.inFlight = true;
      operation.notBefore = 0;
      operation.sends += 1;
      for (const state of affected(operation)) {
        change(state);
        affectedStates.set(refId(state.ref), state);
      }
      for (const ref of operation.handler.readBack?.(operation.body) ?? []) {
        if (!topics.has(ref.topic) || !topicServed(ref.topic) || itemOf(ref) !== undefined)
          continue;
        const state = newItem(ref, true);
        items.set(refId(ref), state);
        affectedStates.set(refId(ref), state);
      }
    }
    const tellUnanswered = (operations: ReadonlyArray<PendingOperation>) =>
      Effect.forEach(operations, (operation) =>
        operation.handler.unanswered === undefined
          ? Effect.void
          : operation.handler.unanswered(operation.id),
      );
    /** Each waits out its own backoff; operations of other keys go on as they would. */
    const backOff = (operations: ReadonlyArray<PendingOperation>, hintMs: number) =>
      Effect.map(now, (failedAt) => {
        for (const operation of operations) {
          operation.failures += 1;
          operation.notBefore =
            failedAt + Math.max(hintMs, backoff(operation.failures, RETRY_BASE_MS, RETRY_MAX_MS));
        }
      });
    // Recorded after every operation of the batch counted its change.
    const asked = [...affectedStates.values()].map((state) => ({ state, counter: state.counter }));
    // Held while out: an unfollow meanwhile leaves the item for this read-back, then drops it.
    for (const { state } of asked) state.holds += 1;
    const sentGeneration = generation;
    const sentAccount = account;
    const reasons = takeReasons(
      sendReasons,
      batch.some((operation) => operation.sends > 1),
    );
    let done = false;
    const served = asked
      .filter((entry) => topicServed(entry.state.ref.topic))
      .slice(0, RELAY_CLIENT_SYNC_MAX_HAVE);
    const readBack = new Set(served.map((entry) => entry.state));
    // In the request from here: `awaitRead` sees what it reads back out from the start.
    yield* inRequest(
      served,
      Effect.gen(function* () {
        for (const operation of batch) {
          if (operation.handler.attempted !== undefined) {
            yield* operation.handler.attempted(operation.id);
          }
        }
        const have = yield* Effect.forEach(served, (entry) => haveOf(entry.state));
        const send = batch.map((operation) => ({
          id: operation.id,
          type: operation.type,
          key: operation.key,
          ttlSeconds: ttlLeft(operation, at),
          body: operation.body,
        }));
        yield* Effect.annotateCurrentSpan({
          "client_sync.send": send.length,
          "client_sync.have": have.length,
        });
        const result = yield* Effect.result(
          options.transport(
            withRelaySyncReason(options.environment, { account: sentAccount, send, have }, reasons),
          ),
        );
        done = true;
        for (const operation of batch) operation.inFlight = false;
        if (generation !== sentGeneration) return;
        if (result._tag === "Failure") {
          if (result.failure.reason === "not_found") {
            for (const operation of batch) operation.sends -= 1;
            return yield* enterFallback;
          }
          // 409 or never sent: the relay did nothing; anything else may have run.
          if (
            result.failure.reason !== "account_mismatch" &&
            result.failure.reason !== "not_sent"
          ) {
            for (const operation of batch) operation.inconclusive = true;
          }
          yield* tellUnanswered(batch);
          yield* backOff(batch, 0);
          return;
        }
        const response = result.success;
        const results = new Map(response.results.map((entry) => [entry.id, entry]));
        let unanswered = false;
        /** Keys whose operation went unanswered the old way: the rest of them wait. */
        const stoppedKeys = new Set<string>();
        // A caller that waits on an outcome then already sees what the response read back.
        const later: Settled = [];
        /** Taken by the old endpoint: this response's reads are from before it ran. */
        const tookLegacy = new Set<PendingOperation>();
        const conclude = Effect.gen(function* () {
          const overtaken = new Set<ItemState>();
          const ran: Array<ItemState> = [];
          let readAgain = false;
          for (const operation of batch) {
            if (generation !== sentGeneration) break;
            const entry = results.get(operation.id);
            if (entry === undefined) {
              operation.inconclusive = true;
              unanswered = true;
              continue;
            }
            for (const state of affected(operation)) {
              // It ran: a read of the other line that left before may hold the old content.
              wrote(state);
              ran.push(state);
              // Not read back in this response (followed meanwhile, or past the 500 a request
              // holds): a read that left before the operation ran may hold the old content.
              if (!readBack.has(state) && topicServed(state.ref.topic)) {
                state.dirty = true;
                state.notBefore = 0;
                readAgain = true;
              }
            }
            if (entry.refused === "unsupported") {
              unsupportedTypes.add(operation.type);
              tookLegacy.add(operation);
              // Its one-off read-backs were read before it ran: not applied either.
              for (const ref of operation.handler.readBack?.(operation.body) ?? []) {
                const state = itemOf(ref);
                if (state?.once === true) overtaken.add(state);
              }
              // Behind one of its key that went unanswered: it goes the old way next pass.
              if (stoppedKeys.has(operation.key)) continue;
              const legacy = yield* toLegacy(operation, later);
              for (const state of legacy.states) overtaken.add(state);
              if (legacy.stalled) stoppedKeys.add(operation.key);
            } else if (entry.refused !== undefined) {
              yield* resolve(
                operation,
                entry.data === undefined
                  ? { _tag: "Refused", code: entry.refused }
                  : { _tag: "Refused", code: entry.refused, data: entry.data },
                later,
              );
            } else {
              yield* resolve(
                operation,
                entry.data === undefined
                  ? { _tag: "Accepted" }
                  : { _tag: "Accepted", data: entry.data },
                later,
              );
            }
          }
          if (readAgain) yield* kickRead("send");
          return { overtaken, ran } satisfies Concluded;
        });
        const applied = new Map<string, unknown>();
        // An operation that ran answers with what this same response read back for it.
        const withReadBack = (operation: PendingOperation, outcome: OperationOutcome) => {
          if (outcome._tag !== "Accepted" || tookLegacy.has(operation)) return outcome;
          const readBack = (operation.handler.readBack?.(operation.body) ?? []).flatMap((ref) =>
            applied.has(refId(ref)) ? [{ ref, body: applied.get(refId(ref)) }] : [],
          );
          return readBack.length === 0 ? outcome : { ...outcome, readBack };
        };
        yield* applyReads(response, served, sentGeneration, conclude, applied).pipe(
          Effect.ensuring(
            Effect.forEach(later, ([operation, outcome]) =>
              Deferred.succeed(operation.outcome, withReadBack(operation, outcome)),
            ),
          ),
        );
        if (unanswered) {
          const left = batch.filter((operation) => !results.has(operation.id));
          yield* tellUnanswered(left);
          const hint = (response.retryAfter ?? 0) * 1_000;
          if (hint > 0) rateLimitedUntil = (yield* now) + hint;
          yield* backOff(left, hint);
        }
      }),
    ).pipe(
      // However the request ends, its operations can go out again; one that died is unanswered.
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          for (const operation of batch) operation.inFlight = false;
          for (const { state } of asked) {
            state.holds -= 1;
            if (state.holds === 0 && state.once && itemOf(state.ref) === state) {
              items.delete(refId(state.ref));
            }
          }
          if (exit._tag === "Success" || done || generation !== sentGeneration) return;
          for (const operation of batch) operation.inconclusive = true;
          yield* tellUnanswered(batch);
          yield* backOff(batch, 0);
        }),
      ),
    );
  });

  const runLine = Effect.fn("ClientSyncEngine.runLine")(function* (
    line: SubscriptionRef.SubscriptionRef<LineState>,
    kicks: Queue.Queue<void>,
    run: Effect.Effect<void>,
    after: Effect.Effect<void>,
    again: () => boolean,
  ) {
    const step = Effect.gen(function* () {
      yield* Queue.take(kicks);
      yield* SubscriptionRef.set(line, { busy: true, kicked: false });
      // A feature's apply that throws must not stop the line; its error may quote content.
      yield* run.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A client sync step failed", {
            interrupted: Cause.hasInterrupts(cause),
          }),
        ),
      );
      yield* after;
      const more = again();
      if (more) yield* Queue.offer(kicks, undefined);
      yield* SubscriptionRef.update(line, (state) => ({
        busy: false,
        kicked: state.kicked || more,
      }));
    });
    return yield* step.pipe(Effect.forever, Effect.forkIn(scope));
  });

  yield* runLine(
    readLine,
    readKicks,
    runRead.pipe(Effect.withSpan("ClientSyncEngine.read")),
    scheduleRead,
    () => {
      if (!usable()) return false;
      if (readAll) return true;
      // An item of a topic the relay does not serve is read the old way, never by this line.
      return lasting().some(
        (state) => state.dirty && state.notBefore === 0 && !unsupportedTopics.has(state.ref.topic),
      );
    },
  );
  yield* runLine(
    sendLine,
    sendKicks,
    runSend.pipe(Effect.withSpan("ClientSyncEngine.send")),
    scheduleSend,
    () => sendAgain,
  );

  const isIdle = (state: LineState) => !state.busy && !state.kicked;
  const waitFor = (
    line: SubscriptionRef.SubscriptionRef<LineState>,
    done: (state: LineState) => boolean,
  ) => SubscriptionRef.changes(line).pipe(Stream.filter(done), Stream.take(1), Stream.runDrain);
  /** Both lines at once: one may start again while the other is waited on. */
  const settle = Effect.fn("ClientSyncEngine.settle")(function* (
    done: (state: LineState) => boolean,
  ) {
    for (;;) {
      yield* waitFor(readLine, done);
      yield* waitFor(sendLine, done);
      if (
        done(yield* SubscriptionRef.get(readLine)) &&
        done(yield* SubscriptionRef.get(sendLine))
      ) {
        return;
      }
    }
  });

  const setAccount = Effect.fn("ClientSyncEngine.setAccount")(function* (next: string | null) {
    if (next === account) return;
    account = next;
    generation += 1;
    for (const state of items.values()) state.buffered.length = 0;
    items.clear();
    readAll = false;
    fallback = false;
    unsupportedTopics.clear();
    unsupportedTypes.clear();
    readReasons.clear();
    sendReasons.clear();
    rateLimitedUntil = 0;
    for (const operation of queue.splice(0)) {
      yield* Deferred.succeed(operation.outcome, { _tag: "Dropped" });
    }
  });

  const follow = Effect.fn("ClientSyncEngine.follow")(function* (ref: TopicRef) {
    if (!topics.has(ref.topic) || account === null) return;
    const held = itemOf(ref);
    if (held !== undefined && !held.once) return;
    if (held === undefined) {
      items.set(refId(ref), newItem(ref, false));
    } else {
      // Held by an operation's read-back: followed from now, and read as a new follow is.
      held.once = false;
      held.pos = undefined;
      held.dirty = true;
      held.notBefore = 0;
    }
    if (topicServed(ref.topic)) yield* kickRead("follow");
    else yield* readLegacy([ref]);
  });

  const unfollow = (ref: TopicRef) =>
    Effect.sync(() => {
      const state = itemOf(ref);
      if (state === undefined) return;
      // A request out still reads it back for its operation: dropped when that ends.
      if (state.holds > 0) state.once = true;
      else items.delete(refId(ref));
    });

  const submit = Effect.fn("ClientSyncEngine.submit")(function* (input: SubmitInput) {
    const settled = (outcome: OperationOutcome) => Effect.succeed(outcome);
    const handler = operations.get(input.type);
    if (handler === undefined)
      return yield* Effect.die(new Error(`${input.type} is not registered`));
    if (Option.isNone(bodyDecoders.get(input.type)!(input.body))) {
      return yield* Effect.die(new Error(`${input.type}: the body does not match its schema`));
    }
    // The relay refuses a larger body; one over its request limit would fail alone forever and
    // hold up every key behind it.
    if (relayMessageJsonBytes(input.body) > RELAY_MESSAGES_MAX_BODY_BYTES) {
      return yield* Effect.die(new Error(`${input.type}: the body is over the relay's size limit`));
    }
    if (account === null) return settled({ _tag: "Dropped" });
    const sentGeneration = generation;
    if (handler.queueOffline !== true && !(yield* online)) return settled({ _tag: "Offline" });
    const maxTtl = handler.definition.maxTtlSeconds ?? 0;
    const at = yield* now;
    const operation: PendingOperation = {
      id: input.resume?.id ?? (yield* random.uuidV4()),
      type: input.type,
      key: input.key,
      body: input.body,
      // A clock set back since it was stored counts from now.
      createdAt: Math.min(input.resume?.createdAt ?? at, at),
      ttlSeconds: Math.min(handler.ttlSeconds ?? RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS, maxTtl),
      handler,
      outcome: yield* Deferred.make<OperationOutcome>(),
      sends: 0,
      inconclusive: false,
      inFlight: false,
      retryAt: 0,
      legacyFailures: 0,
      notBefore: 0,
      failures: 0,
    };
    if (handler.replaceUnsent === true) {
      for (const queued of queue.slice()) {
        if (
          queued.key === input.key &&
          queued.type === input.type &&
          queued.sends === 0 &&
          !queued.inFlight
        ) {
          yield* resolve(queued, { _tag: "Replaced" });
        }
      }
    }
    // The account may have changed while this was being made: never queue it for the new one.
    if (generation !== sentGeneration) return settled({ _tag: "Dropped" });
    queue.push(operation);
    yield* kickSend("send");
    return Deferred.await(operation.outcome);
  });
  const send = (input: Parameters<typeof submit>[0]) => Effect.flatten(submit(input));

  const withdraw = Effect.fn("ClientSyncEngine.withdraw")(function* (id: string) {
    const operation = queue.find((entry) => entry.id === id);
    if (operation === undefined || operation.inFlight) return false;
    yield* resolve(operation, { _tag: "Withdrawn" });
    return true;
  });

  /** Everything waiting for a retry goes now. */
  const sendNow = () => {
    rateLimitedUntil = 0;
    for (const operation of queue) {
      operation.retryAt = 0;
      operation.notBefore = 0;
    }
  };

  const wakeFor = Effect.fn("ClientSyncEngine.wake")(function* (reason: RelayClientSyncReason) {
    sendNow();
    if (account === null || items.size === 0) {
      if (queue.length > 0) yield* kickSend(reason);
      return;
    }
    if (!usable()) {
      yield* readLegacy(lasting().map((state) => state.ref));
      // The old endpoints send what waited for the network too.
      if (queue.length > 0) yield* kickSend(reason);
      return;
    }
    for (const state of lasting()) {
      state.notBefore = 0;
      state.failures = 0;
    }
    readAll = true;
    yield* kickRead(reason);
    yield* readLegacy(
      lasting()
        .filter((state) => unsupportedTopics.has(state.ref.topic))
        .map((state) => state.ref),
    );
    if (queue.length > 0) yield* kickSend(reason);
  });
  const wake = (reason: ClientSyncWake) => wakeFor(reason);

  const retry = Effect.gen(function* () {
    if (queue.length > 0) {
      sendNow();
      yield* kickSend("retry");
    }
    if (!usable()) return;
    let waiting = false;
    for (const state of lasting()) {
      if (!state.dirty || unsupportedTopics.has(state.ref.topic)) continue;
      state.notBefore = 0;
      waiting = true;
    }
    if (waiting) yield* kickRead("retry");
  }).pipe(Effect.withSpan("ClientSyncEngine.retry"));

  const pushConnected = Effect.gen(function* () {
    if (fallback) {
      fallback = false;
      unsupportedTopics.clear();
      unsupportedTypes.clear();
    }
    yield* wakeFor("push-connected");
  }).pipe(Effect.withSpan("ClientSyncEngine.pushConnected"));

  const hint = Effect.fn("ClientSyncEngine.hint")(function* (ref: TopicRef) {
    const state = itemOf(ref);
    if (state === undefined) return;
    if (!topicServed(ref.topic)) return yield* readLegacy([ref]);
    state.dirty = true;
    state.notBefore = 0;
    yield* kickRead("hint");
  });

  const push = Effect.fn("ClientSyncEngine.push")(function* (
    ref: TopicRef,
    apply: Effect.Effect<void>,
  ) {
    const state = itemOf(ref);
    if (state === undefined) return yield* apply;
    const handler = topics.get(ref.topic)!;
    if (handler.definition.kind === "incremental" && (state.inFlight > 0 || state.flushing)) {
      state.buffered.push({ generation, apply });
      return;
    }
    yield* apply;
    wrote(state);
    // A whole topic read while this push came in is read again once that read ends.
    if (state.inFlight > 0) {
      state.dirty = true;
      state.notBefore = 0;
      yield* kickRead("push");
    }
  });

  /**
   * Read, failed and waiting for its backoff, or no longer the channel's to read. Not while it is
   * out, a full read waits, or it is due.
   */
  const readSettled = (ref: TopicRef, at: number) => {
    const state = itemOf(ref);
    if (state === undefined || state.once || !topicServed(ref.topic)) return true;
    if (state.inFlight > 0 || state.flushing || readAll) return false;
    return !(state.dirty && state.notBefore <= at);
  };
  // Either line may hold it (an operation's read-back); each run ends with a line change.
  const awaitRead = (ref: TopicRef) =>
    Stream.merge(SubscriptionRef.changes(readLine), SubscriptionRef.changes(sendLine)).pipe(
      Stream.filterEffect(() => Effect.map(now, (at) => readSettled(ref, at))),
      Stream.take(1),
      Stream.runDrain,
      Effect.withSpan("ClientSyncEngine.awaitRead"),
    );
  const readNow = (ref: TopicRef) =>
    hint(ref).pipe(Effect.andThen(awaitRead(ref)), Effect.withSpan("ClientSyncEngine.readNow"));

  const idle = settle(isIdle);

  return {
    open,
    register,
    registerOperations,
    setAccount,
    follow,
    unfollow,
    submit,
    send,
    withdraw,
    wake,
    retry,
    pushConnected,
    hint,
    push,
    awaitRead,
    readNow,
    idle,
  } satisfies ClientSyncEngine;
});
