import {
  RELAY_MESSAGES_SYNC_PATH,
  RelayMessagesConflictError,
  RelayMessagesSyncResponse,
  type RelayMessagesSyncRequest,
} from "@t3tools/contracts/fwai/relayApi";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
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
import { fwaiServerFeatureOpen } from "../fwaiFeatureGate.ts";
import * as RelayMessageTypes from "./RelayMessageTypes.ts";

// fwai: the environment's message channel to the relay, driven by pushes only: at start, on each
// tunnel reconnect, on a wake, after a write, and while the relay says there is more. Failures
// back off from one second to five minutes. There is no periodic sync.

const RECONNECT_DEBOUNCE = Duration.seconds(3);
const RECONNECT_JITTER_MS = 10_000;
const REQUEST_TIMEOUT = Duration.seconds(15);
const FAILURE_BACKOFF_MS = 1_000;
const FAILURE_BACKOFF_MAX_MS = 5 * 60_000;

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

const make = Effect.gen(function* () {
  const types = yield* RelayMessageTypes.DesktopMessageTypes;
  const bindingEvents = yield* PubSub.unbounded<RelayBinding>();
  const bindings = Stream.fromPubSub(bindingEvents);
  const reconnectEvents = yield* PubSub.sliding<void>(1);
  const reconnected = Stream.fromPubSub(reconnectEvents);
  if (types.size === 0) {
    // Nothing registered: no request is ever made.
    return RelayMessageChannel.of({
      send: Effect.fn("RelayMessageChannel.send")(function* (input) {
        return yield* Effect.die(new Error(`${input.type} is not a registered message type`));
      }),
      wake: Effect.void,
      bindings,
      reconnected,
    });
  }
  const sql = yield* SqlClient.SqlClient;
  const binding = yield* RelayMessageBinding;
  const transport = yield* RelayMessageTransport;
  const reconnects = yield* RelayMessageReconnects;
  // Sliding: triggers that arrive during a round collapse into one more round.
  const rounds = yield* Queue.sliding<void>(1);
  const inbox = yield* Queue.sliding<void>(1);
  const trigger = Queue.offer(rounds, undefined).pipe(Effect.asVoid);
  const triggerInbox = Queue.offer(inbox, undefined).pipe(Effect.asVoid);

  const replaced = yield* RelayMessageTypes.DesktopBindingReplaced;
  const core = yield* makeRelayMessageCore({
    sql,
    types,
    readBinding: binding.read,
    stampBinding: binding.peek,
    onBinding: (next) => PubSub.publish(bindingEvents, next).pipe(Effect.asVoid),
    onBindingReplaced: (key) => Effect.forEach(replaced, (hook) => hook(key), { discard: true }),
    onSend: trigger,
  });
  yield* core.start();

  let retryTimer: Fiber.Fiber<void> | null = null;
  const retryAt = Effect.fn("RelayMessageChannel.retryAt")(function* (at: number | null) {
    if (retryTimer !== null) yield* Fiber.interrupt(retryTimer);
    retryTimer = null;
    if (at === null) return;
    const delay = Math.max(at - (yield* Effect.clockWith((clock) => clock.currentTimeMillis)), 0);
    retryTimer = yield* Effect.sleep(Duration.millis(delay)).pipe(
      Effect.andThen(trigger),
      Effect.forkScoped,
    );
  });

  // A failure holds rounds back until its backoff ends; a wake or a reconnect says the relay is
  // there again and goes ahead at once.
  let failures = 0;
  let backoffUntil = 0;
  let forced = false;
  let backoffTimer: Fiber.Fiber<void> | null = null;
  const force = Effect.sync(() => {
    forced = true;
  }).pipe(Effect.andThen(trigger));
  const round = Effect.fn("RelayMessageChannel.round")(function* () {
    const skipBackoff = forced;
    forced = false;
    if (!skipBackoff && (yield* Clock.currentTimeMillis) < backoffUntil) return;
    const next = yield* core.begin();
    if (next === null) return;
    yield* Effect.annotateCurrentSpan({
      "relay_messages.seq": next.request.seq,
      "relay_messages.send": next.request.send.length,
      "relay_messages.ack": next.request.ack.length,
    });
    const outcome = yield* transport.sync(next.binding, next.request);
    const finished = yield* core.finish(next, outcome);
    yield* Effect.annotateCurrentSpan({ "relay_messages.outcome": outcome._tag });
    if (finished.received) yield* triggerInbox;
    if (backoffTimer !== null) yield* Fiber.interrupt(backoffTimer);
    backoffTimer = null;
    if (finished.failed) {
      failures += 1;
      const delay = Math.min(FAILURE_BACKOFF_MS * 2 ** (failures - 1), FAILURE_BACKOFF_MAX_MS);
      backoffUntil = (yield* Clock.currentTimeMillis) + delay;
      backoffTimer = yield* Effect.sleep(Duration.millis(delay)).pipe(
        Effect.andThen(trigger),
        Effect.forkScoped,
      );
      return;
    }
    failures = 0;
    backoffUntil = 0;
    if (finished.again) yield* trigger;
    yield* retryAt(core.nextKeyRetry());
  });

  yield* Stream.fromQueue(rounds).pipe(
    Stream.runForEach(() =>
      round().pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) =>
            Effect.logWarning("The message channel round failed", { cause }).pipe(
              Effect.andThen(trigger),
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
        yield* force;
        yield* PubSub.publish(reconnectEvents, undefined);
      }),
    ),
    Effect.forkScoped,
  );

  yield* trigger;
  yield* triggerInbox;

  return RelayMessageChannel.of({ send: core.send, wake: force, bindings, reconnected });
});

export const layer = Layer.effect(RelayMessageChannel, make);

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

const failedOutcome: RelaySyncOutcome = { _tag: "Failed" };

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
        Effect.timeoutOption(REQUEST_TIMEOUT),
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

/** The personal agent and group AIs on the channel, each where its stage is open. */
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
const layerSignals = Layer.merge(AgentChannelSignals.layer, ChatBotChannelSignals.layer);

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
