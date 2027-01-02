import {
  RELAY_MESSAGES_SYNC_PATH,
  RelayMessagesConflictError,
  RelayMessagesSyncResponse,
  withRelaySyncReason,
  type RelayEnvironmentSyncReason,
  type RelayMessagesSyncRequest,
} from "@t3tools/contracts/fwai/relayApi";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import {
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../../cloud/config.ts";
import * as CloudManagedEndpointRuntime from "../../cloud/ManagedEndpointRuntime.ts";
import {
  makeRelayMessageCore,
  PROMPT_BACKOFF_MAX_MS,
  REQUEST_TIMEOUT_MS,
  type RelayBinding,
  type RelayMessageInvalid,
  type RelayMessageOutboxFull,
  type RelaySyncOutcome,
} from "./RelayMessageCore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { AgentChannelSignals, agentDesktopHandlings } from "../agentMessages/AgentChannelLocal.ts";
import {
  ChatBotChannelSignals,
  chatBotBindingReplaced,
  chatBotDesktopHandlings,
} from "../../chatBot/ChatBotChannel.ts";
import * as ChatBotTopicStore from "../../chatBot/ChatBotTopicStore.ts";
import { FwaiFeatureGate, fwaiServerFeatureOpen } from "../fwaiFeatureGate.ts";
import * as RelayMessageTypes from "./RelayMessageTypes.ts";
import * as LinkChannelPort from "./link/LinkChannelPort.ts";
import { ShareAcceptedSignal } from "./share/ShareAcceptedSignal.ts";
import { featureDesktopMessages } from "./undelivered.ts";

// fwai: the environment's message channel to the relay, driven by pushes only: at start, on each
// tunnel reconnect, on a wake, after a write, and while the relay says there is more. Failures
// back off from one second to five minutes, one minute while a `prompt` message waits. There is
// no periodic sync.

const RECONNECT_DEBOUNCE = Duration.seconds(3);
const RECONNECT_JITTER_MS = 10_000;
const FAILURE_BACKOFF_MS = 1_000;
const FAILURE_BACKOFF_MAX_MS = 5 * 60_000;
const CATCH_UP_TIMEOUT = Duration.seconds(30);

/** The relay address, account and credential: together under the link-state lock, or not. */
export class RelayMessageBinding extends Context.Service<
  RelayMessageBinding,
  {
    readonly read: Effect.Effect<RelayBinding | null>;
    /** Without the lock, to stamp a row inside a writing transaction. */
    readonly peek: Effect.Effect<RelayBinding | null>;
  }
>()("t3/fwai/relayMessages/RelayMessageChannel/RelayMessageBinding") {}

/** One sync request; never fails, answering `Failed` for no answer. */
export class RelayMessageTransport extends Context.Service<
  RelayMessageTransport,
  {
    readonly sync: (
      binding: RelayBinding,
      request: RelayMessagesSyncRequest,
    ) => Effect.Effect<RelaySyncOutcome>;
  }
>()("t3/fwai/relayMessages/RelayMessageChannel/RelayMessageTransport") {}

/** Each tunnel registration; a reconnect makes the channel sync again. */
export class RelayMessageReconnects extends Context.Service<
  RelayMessageReconnects,
  Stream.Stream<void>
>()("t3/fwai/relayMessages/RelayMessageChannel/RelayMessageReconnects") {}

export class RelayMessageChannel extends Context.Service<
  RelayMessageChannel,
  {
    /** Writes a message to send, inside the caller's SQLite transaction; returns its id. */
    readonly send: (input: {
      readonly type: string;
      readonly key: string;
      readonly body: unknown;
      readonly ttlSeconds?: number;
      /** A catch-up row, paced under this group so new messages keep their room at the relay. */
      readonly background?: string;
    }) => Effect.Effect<
      string,
      RelayMessageOutboxFull | RelayMessageInvalid | RelayMessageTypes.DesktopMessageCallbackError
    >;
    /** The relay woke this environment: sync now. */
    readonly wake: Effect.Effect<void>;
    /** Each complete binding (start, link, account switch, new credential): reconcile copies. */
    readonly bindings: Stream.Stream<RelayBinding>;
    /** Each tunnel reconnect, after the channel tried the relay again. */
    readonly reconnected: Stream.Stream<void>;
  }
>()("t3/fwai/relayMessages/RelayMessageChannel") {}

const failedOutcome: RelaySyncOutcome = { _tag: "Failed" };

/** Catching up with the relay on demand, beside the channel. */
export class RelayMessageCatchUp extends Context.Service<
  RelayMessageCatchUp,
  {
    /**
     * Syncs until the relay has nothing more to hand out, then waits for the inbox rows that match
     * at that moment to be handled. False without a binding, when a request fails, or after 30 s.
     * Never inside a transaction or callback of the channel's: its rounds wait for the writer.
     */
    readonly catchUp: (
      matches: (delivery: { readonly type: string; readonly key: string }) => boolean,
    ) => Effect.Effect<boolean>;
    /** Each sync whose answer the channel took in. */
    readonly synced: Stream.Stream<void>;
  }
>()("t3/fwai/relayMessages/RelayMessageChannel/RelayMessageCatchUp") {}

interface RoundEnd {
  readonly round: number;
  readonly result: "caughtUp" | "more" | "failed" | "abandoned" | "skipped";
}

const make = Effect.gen(function* () {
  const types = yield* RelayMessageTypes.DesktopMessageTypes;
  const bindingEvents = yield* PubSub.unbounded<RelayBinding>();
  const bindings = Stream.fromPubSub(bindingEvents);
  const reconnectEvents = yield* PubSub.sliding<void>(1);
  const reconnected = Stream.fromPubSub(reconnectEvents);
  const syncedEvents = yield* PubSub.unbounded<void>();
  const synced = Stream.fromPubSub(syncedEvents);
  if (types.size === 0) {
    // Nothing registered: no request is ever made.
    return Context.make(
      RelayMessageChannel,
      RelayMessageChannel.of({
        send: Effect.fn("RelayMessageChannel.send")(function* (input) {
          return yield* Effect.die(new Error(`${input.type} is not a registered message type`));
        }),
        wake: Effect.void,
        bindings,
        reconnected,
      }),
    ).pipe(
      Context.add(
        RelayMessageCatchUp,
        RelayMessageCatchUp.of({
          catchUp: Effect.fn("RelayMessageCatchUp.catchUp")(function* () {
            return yield* Effect.succeed(false);
          }),
          synced,
        }),
      ),
    );
  }
  const sql = yield* SqlClient.SqlClient;
  const binding = yield* RelayMessageBinding;
  const transport = yield* RelayMessageTransport;
  const reconnects = yield* RelayMessageReconnects;
  const { environment } = yield* FwaiFeatureGate;
  // Sliding: triggers that arrive during a round collapse into one more round.
  const rounds = yield* Queue.sliding<void>(1);
  const inbox = yield* Queue.sliding<void>(1);
  const runs = yield* Queue.sliding<void>(1);
  // Why the next request goes out, for the dev relay's log; `more` is what one says when nothing
  // else asked for it.
  const reasons = new Set<RelayEnvironmentSyncReason>();
  const trigger = (reason: RelayEnvironmentSyncReason) =>
    Effect.sync(() => {
      if (reason !== "more") reasons.add(reason);
    }).pipe(Effect.andThen(Queue.offer(rounds, undefined)), Effect.asVoid);
  const triggerInbox = Queue.offer(inbox, undefined).pipe(Effect.asVoid);
  const triggerRuns = Queue.offer(runs, undefined).pipe(Effect.asVoid);
  const roundEnds = yield* PubSub.unbounded<RoundEnd>();
  // Something in the inbox was handled or run, for `catchUp` to look again.
  const processed = yield* PubSub.sliding<void>(1);

  // A failure holds rounds back until its backoff ends; a wake, a reconnect or a `prompt` write
  // goes ahead at once.
  let failures = 0;
  let backoffUntil = 0;
  let forced = false;
  let backoffTimer: Fiber.Fiber<void> | null = null;
  // The round waiting on the network, if any. A `prompt` write abandons it unless it carries a
  // `prompt` message itself; `finish` and `store` are never cut short.
  let inFlight: { prompt: boolean; readonly abandon: Deferred.Deferred<void> } | null = null;
  const force = (reason: RelayEnvironmentSyncReason) =>
    Effect.sync(() => {
      forced = true;
    }).pipe(Effect.andThen(trigger(reason)));
  // Inside the writer's transaction: it only signals, since waiting on the round would wait on
  // the writer's own lock.
  const onPrompt = Effect.sync(() => {
    forced = true;
    if (inFlight !== null && !inFlight.prompt) Deferred.doneUnsafe(inFlight.abandon, Effect.void);
  }).pipe(Effect.andThen(trigger("send")));

  const replaced = yield* RelayMessageTypes.DesktopBindingReplaced;
  const core = yield* makeRelayMessageCore({
    sql,
    types,
    readBinding: binding.read,
    stampBinding: binding.peek,
    onBinding: (next) => PubSub.publish(bindingEvents, next).pipe(Effect.asVoid),
    onBindingReplaced: (key) => Effect.forEach(replaced, (hook) => hook(key), { discard: true }),
    onSend: trigger("send"),
    onPrompt,
  });
  yield* core.start();

  let retryTimer: Fiber.Fiber<void> | null = null;
  const retryAt = Effect.fn("RelayMessageChannel.retryAt")(function* (at: number | null) {
    if (retryTimer !== null) yield* Fiber.interrupt(retryTimer);
    retryTimer = null;
    if (at === null) return;
    const delay = Math.max(at - (yield* Effect.clockWith((clock) => clock.currentTimeMillis)), 0);
    retryTimer = yield* Effect.sleep(Duration.millis(delay)).pipe(
      Effect.andThen(trigger("retry")),
      Effect.forkScoped,
    );
  });

  let roundCount = 0;
  const round = Effect.fn("RelayMessageChannel.round")(function* () {
    const number = ++roundCount;
    const end = (result: RoundEnd["result"]) =>
      PubSub.publish(roundEnds, { round: number, result }).pipe(Effect.asVoid);
    const skipBackoff = forced;
    forced = false;
    if (!skipBackoff && (yield* Clock.currentTimeMillis) < backoffUntil)
      return yield* end("skipped");
    const abandon = yield* Deferred.make<void>();
    const flight = { prompt: false, abandon };
    inFlight = flight;
    const sent = yield* Effect.gen(function* () {
      const next = yield* core.begin();
      if (next === null) {
        reasons.clear();
        return null;
      }
      if (failures > 0) reasons.add("retry");
      const why = reasons.size === 0 ? (["more"] as const) : [...reasons];
      reasons.clear();
      flight.prompt = next.prompt;
      // A `prompt` write that came while the request was built and is not in it.
      if (!next.prompt && Deferred.isDoneUnsafe(abandon)) return { next, outcome: null };
      const answer = transport
        .sync(next.binding, withRelaySyncReason(environment, next.request, why))
        .pipe(
          Effect.timeoutOption(Duration.millis(next.timeoutMs)),
          Effect.map(Option.getOrElse(() => failedOutcome)),
        );
      const outcome = next.prompt
        ? yield* answer
        : yield* Effect.raceFirst(answer, Deferred.await(abandon).pipe(Effect.as(null)));
      return { next, outcome };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlight = null;
        }),
      ),
    );
    if (sent === null) return yield* end("failed");
    const { next, outcome } = sent;
    yield* Effect.annotateCurrentSpan({
      "relay_messages.seq": next.request.seq,
      "relay_messages.send": next.request.send.length,
      "relay_messages.ack": next.request.ack.length,
    });
    if (outcome === null) {
      // Abandoned: no conclusion for its rows and no failure; a later seq goes out at once.
      yield* Effect.annotateCurrentSpan({ "relay_messages.outcome": "Abandoned" });
      yield* core.abandon(next);
      // Only a `prompt` write abandons a round; its request may have taken that reason.
      yield* force("send");
      return yield* end("abandoned");
    }
    const finished = yield* core.finish(next, outcome);
    yield* Effect.annotateCurrentSpan({ "relay_messages.outcome": outcome._tag });
    if (finished.synced) yield* PubSub.publish(syncedEvents, undefined);
    if (finished.received) {
      yield* triggerInbox;
      yield* triggerRuns;
    }
    if (backoffTimer !== null) yield* Fiber.interrupt(backoffTimer);
    backoffTimer = null;
    if (finished.failed) {
      failures += 1;
      const max = (yield* core.promptWaiting()) ? PROMPT_BACKOFF_MAX_MS : FAILURE_BACKOFF_MAX_MS;
      const delay = Math.min(FAILURE_BACKOFF_MS * 2 ** (failures - 1), max);
      backoffUntil = (yield* Clock.currentTimeMillis) + delay;
      backoffTimer = yield* Effect.sleep(Duration.millis(delay)).pipe(
        Effect.andThen(trigger("retry")),
        Effect.forkScoped,
      );
      return yield* end("failed");
    }
    failures = 0;
    backoffUntil = 0;
    if (finished.again) yield* trigger("more");
    yield* retryAt(core.nextKeyRetry());
    // Only an older relay (404) ends a round neither answered nor to be repeated.
    yield* end(
      finished.caughtUp ? "caughtUp" : finished.synced || finished.again ? "more" : "failed",
    );
  });

  yield* Stream.fromQueue(rounds).pipe(
    Stream.runForEach(() =>
      round().pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) =>
            Effect.logWarning("The message channel round failed", { cause }).pipe(
              Effect.andThen(trigger("retry")),
              Effect.delay(Duration.millis(FAILURE_BACKOFF_MS)),
            ),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  let inboxTimer: Fiber.Fiber<void> | null = null;
  yield* Stream.fromQueue(inbox).pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const { nextAt } = yield* core.drainInbox();
        yield* PubSub.publish(processed, undefined);
        if (inboxTimer !== null) yield* Fiber.interrupt(inboxTimer);
        inboxTimer = null;
        if (nextAt === null) return;
        const delay = Math.max(nextAt - (yield* Effect.clockWith((c) => c.currentTimeMillis)), 0);
        inboxTimer = yield* Effect.sleep(Duration.millis(delay)).pipe(
          Effect.andThen(triggerInbox),
          Effect.forkScoped,
        );
      }).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Effect.logWarning("The message channel inbox failed", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  // Deliveries for `run`: a free slot takes the next one at once, never waiting for a batch.
  let runsTimer: Fiber.Fiber<void> | null = null;
  yield* Stream.fromQueue(runs).pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const { claims, nextAt } = yield* core.takeRuns();
        for (const claim of claims) {
          yield* core.runOne(claim).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.logWarning("A message channel run failed", { cause }),
            ),
            Effect.ensuring(PubSub.publish(processed, undefined).pipe(Effect.andThen(triggerRuns))),
            Effect.forkScoped,
          );
        }
        if (runsTimer !== null) yield* Fiber.interrupt(runsTimer);
        runsTimer = null;
        if (nextAt === null) return;
        const delay = Math.max(nextAt - (yield* Effect.clockWith((c) => c.currentTimeMillis)), 0);
        runsTimer = yield* Effect.sleep(Duration.millis(delay)).pipe(
          Effect.andThen(triggerRuns),
          Effect.forkScoped,
        );
      }).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Effect.logWarning("The message channel runs failed", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  // A process's first connection lines up across machines only as much as its unjittered startup
  // sync already does; later reconnects, which an outage lines up, are spread.
  let connectedBefore = false;
  yield* reconnects.pipe(
    // cloudflared registers several connections per reconnect.
    Stream.debounce(RECONNECT_DEBOUNCE),
    Stream.runForEach(() =>
      Effect.gen(function* () {
        if (connectedBefore) {
          yield* Effect.sleep(
            Duration.millis(yield* Random.nextIntBetween(0, RECONNECT_JITTER_MS)),
          );
        }
        connectedBefore = true;
        yield* core.resume;
        yield* force("reconnect");
        yield* PubSub.publish(reconnectEvents, undefined);
      }),
    ),
    Effect.forkScoped,
  );

  yield* trigger("start");
  yield* triggerInbox;
  yield* triggerRuns;

  const catchUp = Effect.fn("RelayMessageCatchUp.catchUp")(
    function* (matches: (delivery: { readonly type: string; readonly key: string }) => boolean) {
      if ((yield* binding.read) === null) return false;
      const ends = yield* PubSub.subscribe(roundEnds);
      const progress = yield* PubSub.subscribe(processed);
      // Rounds numbered after this one started after the call, and see `forced`.
      const after = roundCount;
      yield* force("catch-up");
      for (;;) {
        const ended = yield* PubSub.take(ends);
        if (ended.round <= after) continue;
        if (ended.result === "failed") return false;
        if (ended.result === "caughtUp") break;
      }
      const waiting = yield* core.pendingMatching(matches);
      if (waiting === null) return false;
      for (;;) {
        const left = yield* core.pendingMatching(matches, waiting.seqs);
        if (left === null || left.binding !== waiting.binding) return false;
        if (left.seqs.length === 0) return true;
        yield* PubSub.take(progress);
      }
    },
    Effect.scoped,
    Effect.timeoutOption(CATCH_UP_TIMEOUT),
    Effect.map(Option.getOrElse(() => false)),
    Effect.orElseSucceed(() => false),
  );

  return Context.make(
    RelayMessageChannel,
    RelayMessageChannel.of({ send: core.send, wake: force("wake"), bindings, reconnected }),
  ).pipe(Context.add(RelayMessageCatchUp, RelayMessageCatchUp.of({ catchUp, synced })));
});

export const layer = Layer.effectContext(make);

const readSecret = (secrets: ServerSecretStore.ServerSecretStore["Service"], name: string) =>
  secrets.get(name).pipe(
    Effect.map((bytes) =>
      Option.isSome(bytes) && bytes.value.length > 0 ? new TextDecoder().decode(bytes.value) : null,
    ),
    Effect.orElseSucceed(() => null),
  );

const layerBinding = Layer.effect(
  RelayMessageBinding,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const runtime = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
    const peek = Effect.all([
      readSecret(secrets, RELAY_URL_SECRET),
      readSecret(secrets, CLOUD_LINKED_USER_ID),
      readSecret(secrets, RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    ]).pipe(
      Effect.map(([relayUrl, accountId, credential]) =>
        relayUrl === null || accountId === null || credential === null
          ? null
          : { relayUrl, accountId, credential },
      ),
    );
    return RelayMessageBinding.of({ read: runtime.withLinkStateLock(peek), peek });
  }),
);

const decodeResponse = Schema.decodeUnknownEffect(RelayMessagesSyncResponse);
const decodeConflict = Schema.decodeUnknownOption(
  Schema.TaggedStruct("RelayMessagesConflictError", {
    reason: RelayMessagesConflictError.fields.reason,
    maxSeq: RelayMessagesConflictError.fields.maxSeq,
  }),
);

export const layerTransport = Layer.effect(
  RelayMessageTransport,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    return RelayMessageTransport.of({
      sync: Effect.fn("RelayMessageTransport.sync")(
        function* (binding, request) {
          const response = yield* http.execute(
            HttpClientRequest.post(
              `${binding.relayUrl.replace(/\/+$/u, "")}${RELAY_MESSAGES_SYNC_PATH}`,
            ).pipe(
              HttpClientRequest.setHeader("authorization", `Bearer ${binding.credential}`),
              HttpClientRequest.bodyJsonUnsafe(request),
            ),
          );
          yield* Effect.annotateCurrentSpan({ "relay_messages.status": response.status });
          switch (response.status) {
            case 200:
              return {
                _tag: "Ok",
                response: yield* decodeResponse(yield* response.json),
              } satisfies RelaySyncOutcome;
            case 401:
              return { _tag: "Unauthorized" } satisfies RelaySyncOutcome;
            case 404:
              return { _tag: "NotFound" } satisfies RelaySyncOutcome;
            case 409: {
              const conflict = decodeConflict(yield* response.json);
              if (Option.isNone(conflict)) return failedOutcome;
              return conflict.value.reason === "stale_seq" && conflict.value.maxSeq !== undefined
                ? ({ _tag: "StaleSeq", maxSeq: conflict.value.maxSeq } satisfies RelaySyncOutcome)
                : ({ _tag: "AccountMismatch" } satisfies RelaySyncOutcome);
            }
            default:
              return failedOutcome;
          }
        },
        Effect.timeoutOption(Duration.millis(REQUEST_TIMEOUT_MS)),
        Effect.map(Option.getOrElse(() => failedOutcome)),
        Effect.orElseSucceed(() => failedOutcome),
        Effect.catchDefect(() => Effect.succeed(failedOutcome)),
      ),
    });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

const layerReconnects = Layer.effect(
  RelayMessageReconnects,
  Effect.gen(function* () {
    const runtime = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
    return runtime.tunnelConnectedBroadcast ?? Stream.empty;
  }),
);

/** Each feature's types on the channel, where its stage is open. */
const layerTypes = Layer.effect(
  RelayMessageTypes.DesktopMessageTypes,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const agent = yield* fwaiServerFeatureOpen("agentMessages");
    const chatBots = yield* fwaiServerFeatureOpen("chatBotMessages");
    const binding = yield* RelayMessageBinding;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const random = yield* SecureRandom.SecureRandom;
    return RelayMessageTypes.make([
      ...(agent
        ? agentDesktopHandlings({
            sql,
            account: binding.peek.pipe(Effect.map((current) => current?.accountId ?? null)),
            environmentId: environment.getEnvironmentId,
            signals: yield* AgentChannelSignals,
            uuid: random.uuidV4().pipe(Effect.orDie),
          })
        : []),
      ...(chatBots
        ? chatBotDesktopHandlings({
            sql,
            signals: yield* ChatBotChannelSignals,
            topics: yield* ChatBotTopicStore.ChatBotTopicStore,
          })
        : []),
      ...(yield* featureDesktopMessages()),
    ]);
  }),
);

/** What group AIs keep under a message's binding goes with that binding's outbox rows. */
const layerBindingReplaced = Layer.effectContext(
  Effect.gen(function* () {
    const hooks = (yield* fwaiServerFeatureOpen("chatBotMessages"))
      ? [
          chatBotBindingReplaced({
            sql: yield* SqlClient.SqlClient,
            signals: yield* ChatBotChannelSignals,
          }),
        ]
      : [];
    return Context.make(RelayMessageTypes.DesktopBindingReplaced, hooks);
  }),
);

/** The channel as the server runs it, with each feature's types where its stage is open. */
const layerSignals = Layer.mergeAll(
  AgentChannelSignals.layer,
  ChatBotChannelSignals.layer,
  ShareAcceptedSignal.layer,
  LinkChannelPort.layerInbound,
);

export const layerLive = layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerTypes.pipe(Layer.provide(Layer.merge(layerBinding, ChatBotTopicStore.layer))),
      layerBindingReplaced,
      layerBinding,
      layerTransport,
      layerReconnects,
    ),
  ),
  Layer.provideMerge(Layer.merge(layerBinding, layerSignals)),
);
