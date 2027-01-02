import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  defineRelayMessageType,
  RELAY_MESSAGES_WAKE_BODY,
  RELAY_MESSAGES_WAKE_ENVELOPE_ID,
  type RelayMessagesSyncRequest,
} from "@t3tools/contracts/fwai/relayApi";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { RELAY_LINK_DELIVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { sha256Hex } from "../../link/linkEnvelopeRoute.ts";
import { FwaiFeatureGate } from "../fwaiFeatureGate.ts";
import createChannelTables from "../../persistence/fwai/Migrations/027_RelayMessages.ts";
import * as RelayMessageChannel from "./RelayMessageChannel.ts";
import {
  durableTransaction,
  RelayMessageCoreFaults,
  type RelaySyncOutcome,
} from "./RelayMessageCore.ts";
import * as RelayMessageTypes from "./RelayMessageTypes.ts";
import { firstUse, verifyWakeProof } from "./wakeRoute.ts";

const Note = defineRelayMessageType({
  type: "test.note",
  latest: false,
  maxTtlSeconds: 600,
  body: Schema.Struct({ text: Schema.String }),
});
const Copy = defineRelayMessageType({
  type: "test.copy",
  latest: true,
  body: Schema.Struct({ text: Schema.String }),
});
const binding = { relayUrl: "https://relay.example.test", accountId: "acct", credential: "cred" };
const SECRET = "s3cr3t-body";

const sqlite = Layer.effect(
  SqlClient.SqlClient,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createChannelTables;
    return sql;
  }),
).pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

/** The channel with a scripted relay; every request it makes lands in `calls`. */
const makeChannel = (options: {
  readonly types: ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>>;
  readonly answers?: Array<RelaySyncOutcome>;
}) =>
  Effect.gen(function* () {
    const calls = yield* Queue.unbounded<RelayMessagesSyncRequest>();
    const reconnects = yield* PubSub.unbounded<void>();
    const database = yield* Layer.build(sqlite);
    const ok: RelaySyncOutcome = {
      _tag: "Ok",
      response: { results: [], receive: [], more: false },
    };
    const context = yield* Layer.build(
      RelayMessageChannel.layer.pipe(
        Layer.provide([
          Layer.succeedContext(database),
          RelayMessageTypes.layer(options.types),
          Layer.succeed(RelayMessageChannel.RelayMessageBinding, {
            read: Effect.succeed(binding),
            peek: Effect.succeed(binding),
          }),
          Layer.succeed(RelayMessageChannel.RelayMessageTransport, {
            sync: (_, request) =>
              Queue.offer(calls, request).pipe(Effect.as(options.answers?.shift() ?? ok)),
          }),
          Layer.succeed(RelayMessageChannel.RelayMessageReconnects, Stream.fromPubSub(reconnects)),
          SecureRandom.layerWebCrypto,
        ]),
      ),
    );
    const channel = Context.get(context, RelayMessageChannel.RelayMessageChannel);
    return {
      channel,
      calls,
      sql: Context.get(database, SqlClient.SqlClient),
      reconnect: PubSub.publish(reconnects, undefined),
    };
  });

it.effect(
  "with no message types it never calls the relay: not at start, on reconnect or on a wake",
  () =>
    Effect.gen(function* () {
      const { channel, calls, reconnect } = yield* makeChannel({ types: [] });
      yield* reconnect;
      yield* channel.wake;
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Queue.size(calls), 0);
    }).pipe(Effect.scoped),
);

it.effect(
  "syncs at start, on a wake and after a reconnect, backs off on failure, never on a timer",
  () =>
    Effect.gen(function* () {
      const { channel, calls, reconnect } = yield* makeChannel({
        types: [RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void })],
        answers: [
          { _tag: "Ok", response: { results: [], receive: [], more: false } },
          { _tag: "Failed" },
        ],
      });
      const first = yield* Queue.take(calls);
      assert.deepStrictEqual(first.accepts, [Note.type]);
      yield* channel.wake;
      const second = yield* Queue.take(calls);
      assert.isAbove(second.seq, first.seq);
      // The failed one is retried after a second, then nothing more.
      yield* TestClock.adjust("1 second");
      yield* Queue.take(calls);
      yield* TestClock.adjust("6 hours");
      assert.strictEqual(yield* Queue.size(calls), 0);
      yield* reconnect;
      yield* TestClock.adjust("14 seconds");
      yield* Queue.take(calls);
    }).pipe(Effect.scoped),
);

it.effect(
  "the first tunnel connection syncs right after its debounce; later reconnects keep their jitter",
  () =>
    Effect.gen(function* () {
      const { calls, reconnect } = yield* makeChannel({
        types: [RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void })],
      });
      // cloudflared registers four connections about a second apart; each burst syncs once.
      const connect = Effect.gen(function* () {
        for (let connection = 0; connection < 4; connection++) {
          yield* reconnect;
          yield* TestClock.adjust("1 second");
        }
        yield* TestClock.adjust("2 seconds");
      });
      // Messages that reached the relay after the startup sync wait only for the debounce.
      yield* Queue.take(calls);
      yield* connect;
      assert.strictEqual(yield* Queue.size(calls), 1);
      yield* Queue.take(calls);
      yield* connect;
      assert.strictEqual(yield* Queue.size(calls), 0);
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(yield* Queue.size(calls), 1);
      yield* Queue.take(calls);
      yield* TestClock.adjust("6 hours");
      assert.strictEqual(yield* Queue.size(calls), 0);
    }).pipe(
      Effect.scoped,
      // The longest jitter, so a jittered sync cannot pass for an immediate one.
      Effect.provideService(Random.Random, {
        nextDoubleUnsafe: () => 1 - Number.EPSILON,
        nextIntUnsafe: () => Number.MAX_SAFE_INTEGER,
      }),
    ),
);

it.effect("a written message starts a round", () =>
  Effect.gen(function* () {
    const { channel, calls } = yield* makeChannel({
      types: [RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void })],
    });
    yield* Queue.take(calls);
    const id = yield* channel.send({ type: Note.type, key: "k", body: { text: "hi" } });
    const sent = yield* Queue.take(calls);
    assert.deepStrictEqual(
      sent.send.map((message) => (message as { readonly id: string }).id),
      [id],
    );
  }).pipe(Effect.scoped),
);

it.effect("tells a dev relay why each request went out", () =>
  Effect.gen(function* () {
    const ok: RelaySyncOutcome = {
      _tag: "Ok",
      response: { results: [], receive: [], more: false },
    };
    const { channel, calls, reconnect } = yield* makeChannel({
      types: [RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void })],
      answers: [ok, { _tag: "Failed" }],
    });
    const reason = Effect.map(Queue.take(calls), (request) => request.reason);
    assert.deepStrictEqual(yield* reason, ["start"]);
    yield* channel.wake;
    assert.deepStrictEqual(yield* reason, ["wake"]);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* reason, ["retry"]);
    yield* reconnect;
    yield* TestClock.adjust("3 seconds");
    assert.deepStrictEqual(yield* reason, ["reconnect"]);
    yield* channel.send({ type: Note.type, key: "k", body: { text: "hi" } });
    assert.deepStrictEqual(yield* reason, ["send"]);
  }).pipe(Effect.scoped),
);

it.effect("a staging or prod server sends no reason", () =>
  Effect.forEach(["staging", "prod"] as const, (environment) =>
    Effect.gen(function* () {
      const { channel, calls } = yield* makeChannel({
        types: [RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void })],
      });
      assert.notProperty(yield* Queue.take(calls), "reason");
      yield* channel.wake;
      assert.notProperty(yield* Queue.take(calls), "reason");
    }).pipe(
      Effect.scoped,
      Effect.provideService(FwaiFeatureGate, {
        ...FwaiFeatureGate.defaultValue(),
        environment,
      }),
    ),
  ),
);

const sentIds = (request: RelayMessagesSyncRequest) =>
  request.send.map((message) => (message as { readonly id: string }).id);

it.effect(
  "a key the relay leaves open backs off alone: later keys still go, and nothing spins",
  () =>
    Effect.gen(function* () {
      // The relay answers without a conclusion for any message, so every key sent backs off.
      const { channel, calls, sql } = yield* makeChannel({
        types: [RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void })],
      });
      yield* Queue.take(calls);
      const late = yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let index = 0; index < 250; index++) {
            yield* channel.send({ type: Note.type, key: "stuck", body: { text: `${index}` } });
          }
          return yield* channel.send({ type: Note.type, key: "other", body: { text: "late" } });
        }),
      );
      const first = yield* Queue.take(calls);
      assert.notInclude(sentIds(first), late);
      // With "stuck" held back, the next round reaches past its rows.
      const second = yield* Queue.take(calls);
      assert.include(sentIds(second), late);
      yield* TestClock.adjust("10 millis");
      assert.strictEqual(yield* Queue.size(calls), 0);
      // Each key retries on its own backoff, up to five minutes apart: a handful per cycle.
      for (let minute = 0; minute < 60; minute++) yield* TestClock.adjust("1 minute");
      assert.isAtMost(yield* Queue.size(calls), 60);
    }).pipe(Effect.scoped),
);

it.effect("after an older relay, a reconnect does not retry keys that are gone", () =>
  Effect.gen(function* () {
    const ok: RelaySyncOutcome = {
      _tag: "Ok",
      response: { results: [], receive: [], more: false },
    };
    const refused: Array<string> = [];
    const { channel, calls, reconnect } = yield* makeChannel({
      types: [
        RelayMessageTypes.handling({
          definition: Copy,
          handle: () => Effect.void,
          onRefused: (message, code) =>
            Effect.sync(() => void refused.push(`${message.id}:${code}`)),
        }),
      ],
      answers: [ok, ok, { _tag: "NotFound" }],
    });
    yield* Queue.take(calls);
    const id = yield* channel.send({ type: Copy.type, key: "k", body: { text: "v" } });
    assert.deepStrictEqual(sentIds(yield* Queue.take(calls)), [id]);
    // "k" got no conclusion and backs off; the relay then turns out to have no channel.
    yield* channel.wake;
    yield* Queue.take(calls);
    assert.deepStrictEqual(refused, [`${id}:unsupported`]);
    yield* reconnect;
    yield* TestClock.adjust("14 seconds");
    yield* Queue.take(calls);
    yield* TestClock.adjust("10 millis");
    for (let minute = 0; minute < 60; minute++) yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Queue.size(calls), 0);
  }).pipe(Effect.scoped),
);

it.effect(
  "the flushed commit applies its writes, rolls back on failure and restores the pragmas",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE t (n INTEGER)`;
      yield* durableTransaction(sql, sql`INSERT INTO t VALUES (1)`);
      yield* durableTransaction(
        sql,
        Effect.gen(function* () {
          yield* sql`INSERT INTO t VALUES (2)`;
          return yield* Effect.fail("stop");
        }),
      ).pipe(Effect.ignore);
      const rows = yield* sql<{ readonly n: number }>`SELECT n FROM t`;
      assert.deepStrictEqual(
        rows.map((row) => row.n),
        [1],
      );
      const synchronous = yield* sql<{ readonly synchronous: number }>`PRAGMA synchronous`;
      assert.strictEqual(synchronous[0]?.synchronous, 1);
    }).pipe(Effect.provide(sqlite)),
);

it.effect("logs and spans of a failing delivery carry no body", () =>
  Effect.gen(function* () {
    const logged: Array<string> = [];
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const delivery = (id: string, body: unknown) => ({
      id,
      type: Note.type,
      key: "k",
      ttlSeconds: 60,
      body,
    });
    yield* Effect.gen(function* () {
      const { calls } = yield* makeChannel({
        types: [
          RelayMessageTypes.handling({
            definition: Note,
            handle: () =>
              Effect.fail(new RelayMessageTypes.DesktopMessageHandlerError({ cause: "no" })),
          }),
        ],
        answers: [
          {
            _tag: "Ok",
            response: {
              results: [],
              receive: [
                delivery(SecureRandom.uuidV4Unsafe(), { text: SECRET }),
                delivery(SecureRandom.uuidV4Unsafe(), { wrong: SECRET }),
              ],
              more: false,
            },
          },
        ],
      });
      yield* Queue.take(calls);
      yield* Queue.take(calls);
      for (let attempt = 0; attempt < 12; attempt++) yield* TestClock.adjust("5 minutes");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Logger.layer([
          Logger.make((options) => void logged.push(Logger.formatLogFmt.log(options))),
        ]),
      ),
      Effect.provideService(Tracer.Tracer, tracer),
    );
    assert.isTrue(logged.some((line) => line.includes("could not be handled")));
    const attributes = spans.flatMap((span) =>
      [...span.attributes].map(([key, value]) => `${key}=${String(value)}`),
    );
    assert.deepStrictEqual(
      [...logged, ...attributes].filter((line) => line.includes(SECRET)),
      [],
    );
  }),
);

const environmentId = EnvironmentId.make("env-server");
const relayIssuer = "https://relay.example.test";
const mintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
it.effect("a wake counts only with the relay's signature for this environment", () =>
  Effect.gen(function* () {
    const proof = (claims: { readonly envelopeId?: string; readonly environment?: string } = {}) =>
      Effect.gen(function* () {
        return yield* signRelayJwt({
          privateKey: mintKeys.privateKey,
          typ: RELAY_LINK_DELIVERY_TYP,
          payload: {
            iss: relayIssuer,
            aud: `t3-env:${claims.environment ?? environmentId}`,
            sub: environmentId,
            jti: "wake-1",
            iat: 0,
            exp: 300,
            environmentId: claims.environment ?? environmentId,
            envelopeId: claims.envelopeId ?? RELAY_MESSAGES_WAKE_ENVELOPE_ID,
            bodySha256: yield* sha256Hex(RELAY_MESSAGES_WAKE_BODY),
          },
        });
      });
    const body = RELAY_MESSAGES_WAKE_BODY;
    const verify = (proof: string | undefined, signed = body) =>
      verifyWakeProof({
        proof,
        body: signed,
        publicKey: mintKeys.publicKey,
        issuer: relayIssuer,
        environmentId,
      });
    assert.strictEqual(yield* verify(yield* proof()), "wake-1");
    assert.isNull(yield* verify(undefined));
    assert.isNull(yield* verify(yield* proof(), '{"x":1}'));
    assert.isNull(yield* verify(yield* proof({ envelopeId: "vault:1" })));
    assert.isNull(yield* verify(yield* proof({ environment: "env-other" })));
    // A replayed proof wakes nothing until its lifetime is over.
    assert.isTrue(firstUse("replayed", 0));
    assert.isFalse(firstUse("replayed", 60_000));
    assert.isTrue(firstUse("replayed", 11 * 60_000));
  }).pipe(Effect.provide(PlatformNodeCrypto.layer)),
);

// Run, prompt and catch-up: a relay the test answers call by call.

const Task = defineRelayMessageType({
  type: "test.task",
  latest: false,
  maxTtlSeconds: 600,
  body: Schema.Struct({ text: Schema.String }),
});
const Status = defineRelayMessageType({
  type: "test.status",
  latest: true,
  body: Schema.Struct({ text: Schema.String }),
});
const Grant = defineRelayMessageType({
  type: "test.grant",
  latest: true,
  body: Schema.Struct({ text: Schema.String }),
});

interface Call {
  readonly request: RelayMessagesSyncRequest;
  readonly answer: Deferred.Deferred<RelaySyncOutcome>;
  /** The channel stopped waiting for it. */
  readonly dropped: Deferred.Deferred<void>;
}

const answered = (
  call: Call,
  options: {
    readonly accept?: boolean;
    readonly receive?: ReadonlyArray<unknown>;
    readonly more?: boolean;
  } = {},
) =>
  Deferred.succeed(call.answer, {
    _tag: "Ok",
    response: {
      results: options.accept === false ? [] : sentIds(call.request).map((id) => ({ id })),
      receive: options.receive ?? [],
      more: options.more ?? false,
    },
  } satisfies RelaySyncOutcome);

const deliveryOf = (type: string, key: string, text = key) => ({
  id: SecureRandom.uuidV4Unsafe(),
  type,
  key,
  body: { text },
});

/** Runs wait on the gate named by their text; `started` names each text as its run begins. */
const makeGates = Effect.gen(function* () {
  const started = yield* Queue.unbounded<string>();
  const gates = new Map<string, Deferred.Deferred<void>>();
  const gate = (key: string) => {
    let deferred = gates.get(key);
    if (deferred === undefined) {
      deferred = Deferred.makeUnsafe<void>();
      gates.set(key, deferred);
    }
    return deferred;
  };
  const run = (delivery: RelayMessageTypes.DesktopDelivery<{ readonly text: string }>) =>
    Queue.offer(started, delivery.body.text).pipe(
      Effect.andThen(Deferred.await(gate(delivery.body.text))),
    );
  return { started, run, open: (key: string) => Deferred.succeed(gate(key), undefined) };
});

const controlledChannel = (options: {
  readonly types: ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>>;
  readonly onPoint?: (label: string) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const calls = yield* Queue.unbounded<Call>();
    const database = yield* Layer.build(sqlite);
    const bound: { current: typeof binding | null } = { current: binding };
    const context = yield* Layer.build(
      RelayMessageChannel.layer.pipe(
        Layer.provide([
          Layer.succeedContext(database),
          RelayMessageTypes.layer(options.types),
          Layer.succeed(RelayMessageChannel.RelayMessageBinding, {
            read: Effect.sync(() => bound.current),
            peek: Effect.sync(() => bound.current),
          }),
          Layer.succeed(RelayMessageChannel.RelayMessageTransport, {
            sync: (_, request) =>
              Effect.gen(function* () {
                const call: Call = {
                  request,
                  answer: yield* Deferred.make<RelaySyncOutcome>(),
                  dropped: yield* Deferred.make<void>(),
                };
                yield* Queue.offer(calls, call);
                return yield* Deferred.await(call.answer).pipe(
                  Effect.onInterrupt(() => Deferred.succeed(call.dropped, undefined)),
                );
              }),
          }),
          Layer.succeed(RelayMessageChannel.RelayMessageReconnects, Stream.empty),
          SecureRandom.layerWebCrypto,
        ]),
      ),
    ).pipe(
      Effect.provideService(RelayMessageCoreFaults, {
        point: options.onPoint ?? (() => Effect.void),
        committed: () => Effect.void,
      }),
    );
    const sql = Context.get(database, SqlClient.SqlClient);
    return {
      channel: Context.get(context, RelayMessageChannel.RelayMessageChannel),
      catchUp: Context.get(context, RelayMessageChannel.RelayMessageCatchUp),
      calls,
      sql,
      bound,
      pending: (state = "pending") =>
        sql<{ readonly key: string }>`SELECT key FROM fwai_message_inbox WHERE state = ${state}
          ORDER BY seq`.pipe(Effect.map((rows) => rows.map((row) => row.key))),
    };
  });

it.effect(
  "four stuck runs hold back neither handled types nor the reserved slot, and a freed slot runs the next at once",
  () =>
    Effect.gen(function* () {
      const gates = yield* makeGates;
      const handled = yield* Queue.unbounded<string>();
      const { calls } = yield* controlledChannel({
        types: [
          RelayMessageTypes.handling({
            definition: Note,
            handle: (delivery) => Queue.offer(handled, delivery.key).pipe(Effect.asVoid),
          }),
          RelayMessageTypes.handling({ definition: Task, run: gates.run }),
          RelayMessageTypes.handling({ definition: Status, run: gates.run, reserved: true }),
        ],
      });
      yield* answered(yield* Queue.take(calls), {
        receive: [
          ...["t1", "t2", "t3", "t4", "t5"].map((key) => deliveryOf(Task.type, key)),
          deliveryOf(Status.type, "status"),
          deliveryOf(Note.type, "note"),
        ],
      });
      const first = new Set<string>();
      for (let index = 0; index < 5; index++) first.add(yield* Queue.take(gates.started));
      assert.deepStrictEqual([...first].toSorted(), ["status", "t1", "t2", "t3", "t4"]);
      assert.strictEqual(yield* Queue.take(handled), "note");
      // t2–t4 and the status stay stuck; t1's slot goes to t5 alone.
      yield* gates.open("t1");
      assert.strictEqual(yield* Queue.take(gates.started), "t5");
    }).pipe(Effect.scoped),
);

it.effect(
  "runs of one key run one at a time in order, and a run that outlives its binding is not marked",
  () =>
    Effect.gen(function* () {
      const gates = yield* makeGates;
      const points = yield* Queue.unbounded<string>();
      const { calls, bound, pending } = yield* controlledChannel({
        types: [RelayMessageTypes.handling({ definition: Task, run: gates.run })],
        onPoint: (label) => Queue.offer(points, label).pipe(Effect.asVoid),
      });
      yield* answered(yield* Queue.take(calls), {
        receive: [
          deliveryOf(Task.type, "k", "k1"),
          deliveryOf(Task.type, "k", "k2"),
          deliveryOf(Task.type, "j", "j1"),
        ],
      });
      const first = new Set([yield* Queue.take(gates.started), yield* Queue.take(gates.started)]);
      assert.deepStrictEqual([...first].toSorted(), ["j1", "k1"]);
      // j2 is taken by a scan that also saw k2, while k1 still runs.
      yield* gates.open("j1");
      yield* answered(yield* Queue.take(calls), { receive: [deliveryOf(Task.type, "j", "j2")] });
      assert.strictEqual(yield* Queue.take(gates.started), "j2");
      yield* gates.open("j2");
      assert.deepStrictEqual(yield* pending(), ["k", "k"]);
      // Another account while k1 runs: k1 ends unmarked, and back under the first one it runs
      // again ahead of k2.
      bound.current = { ...binding, accountId: "other" };
      yield* gates.open("k1");
      while ((yield* Queue.take(points)) !== "run.afterCommit");
      assert.deepStrictEqual(yield* pending(), ["k", "k"]);
      bound.current = binding;
      yield* answered(yield* Queue.take(calls), { receive: [deliveryOf(Task.type, "n", "n1")] });
      const again = new Set([yield* Queue.take(gates.started), yield* Queue.take(gates.started)]);
      assert.deepStrictEqual([...again].toSorted(), ["k1", "n1"]);
    }).pipe(Effect.scoped),
);

it.effect("a run over 30 seconds counts as a failure and is retried with backoff", () =>
  Effect.gen(function* () {
    const runs = yield* Queue.unbounded<string>();
    const failed = yield* Deferred.make<string>();
    const { calls, pending } = yield* controlledChannel({
      types: [
        RelayMessageTypes.handling({
          definition: Task,
          run: (delivery) => Queue.offer(runs, delivery.key).pipe(Effect.andThen(Effect.never)),
          onFailed: (_, reason) => Deferred.succeed(failed, reason).pipe(Effect.asVoid),
        }),
      ],
    });
    yield* answered(yield* Queue.take(calls), { receive: [deliveryOf(Task.type, "slow")] });
    for (let attempt = 0; attempt < 10; attempt++) {
      yield* Queue.take(runs);
      yield* TestClock.adjust("30 seconds");
      yield* TestClock.adjust("5 minutes");
    }
    assert.strictEqual(yield* Deferred.await(failed), "failed");
    assert.deepStrictEqual(yield* pending(), []);
  }).pipe(Effect.scoped),
);

it.effect(
  "a prompt write goes out at once past the channel's backoff, and backs off at most a minute",
  () =>
    Effect.gen(function* () {
      const { channel, calls } = yield* controlledChannel({
        types: [
          RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void }),
          RelayMessageTypes.handling({ definition: Grant, prompt: true }),
        ],
      });
      // Ten failures back the channel off for five minutes.
      for (let failure = 1; failure <= 10; failure++) {
        yield* Deferred.succeed((yield* Queue.take(calls)).answer, { _tag: "Failed" });
        if (failure < 10) yield* TestClock.adjust(`${2 ** (failure - 1)} seconds`);
      }
      yield* TestClock.adjust("4 minutes");
      assert.strictEqual(yield* Queue.size(calls), 0);
      const id = yield* channel.send({ type: Grant.type, key: "share", body: { text: "none" } });
      const prompt = yield* Queue.take(calls);
      assert.deepStrictEqual(sentIds(prompt.request), [id]);
      // While it waits, failures retry within a minute, not five.
      yield* Deferred.succeed(prompt.answer, { _tag: "Failed" });
      for (let retry = 0; retry < 3; retry++) {
        yield* TestClock.adjust("1 minute");
        const again = yield* Queue.take(calls);
        assert.include(sentIds(again.request), id);
        yield* Deferred.succeed(again.answer, { _tag: "Failed" });
      }
    }).pipe(Effect.scoped),
);

it.effect("a prompt write clears its key's backoff and goes out at once", () =>
  Effect.gen(function* () {
    const { channel, calls } = yield* controlledChannel({
      types: [RelayMessageTypes.handling({ definition: Grant, prompt: true })],
    });
    yield* answered(yield* Queue.take(calls));
    const first = yield* channel.send({ type: Grant.type, key: "share", body: { text: "a" } });
    // The relay leaves it open three times: the key now waits four seconds.
    for (const wait of ["1 second", "2 seconds", "0 seconds"] as const) {
      const call = yield* Queue.take(calls);
      assert.deepStrictEqual(sentIds(call.request), [first]);
      yield* answered(call, { accept: false });
      if (wait !== "0 seconds") yield* TestClock.adjust(wait);
    }
    // The unsent older value gives way to the newer one, which skips the key's wait.
    const second = yield* channel.send({ type: Grant.type, key: "share", body: { text: "" } });
    assert.deepStrictEqual(sentIds((yield* Queue.take(calls)).request), [second]);
  }).pipe(Effect.scoped),
);

it.effect(
  "a prompt write abandons a request in flight without counting a failure, but never one carrying a prompt",
  () =>
    Effect.gen(function* () {
      const { channel, calls } = yield* controlledChannel({
        types: [
          RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void }),
          RelayMessageTypes.handling({ definition: Grant, prompt: true }),
        ],
      });
      // One failure: the next one backs off two seconds.
      yield* Deferred.succeed((yield* Queue.take(calls)).answer, { _tag: "Failed" });
      yield* TestClock.adjust("1 second");
      const stuck = yield* Queue.take(calls);
      const note = yield* channel.send({ type: Note.type, key: "n", body: { text: "n" } });
      const grant = yield* channel.send({ type: Grant.type, key: "share", body: { text: "" } });
      yield* Deferred.await(stuck.dropped);
      const resent = yield* Queue.take(calls);
      assert.isAbove(resent.request.seq, stuck.request.seq);
      assert.deepStrictEqual(sentIds(resent.request), [grant, note]);
      yield* Deferred.succeed(resent.answer, { _tag: "Failed" });
      yield* TestClock.adjust("1999 millis");
      assert.strictEqual(yield* Queue.size(calls), 0);
      yield* TestClock.adjust("1 milli");
      const carrying = yield* Queue.take(calls);
      // A request with a prompt message is not abandoned for the next one.
      const next = yield* channel.send({ type: Grant.type, key: "share", body: { text: "b" } });
      yield* TestClock.adjust("9 seconds");
      assert.strictEqual(yield* Queue.size(calls), 0);
      assert.isFalse(yield* Deferred.isDone(carrying.dropped));
      // It times out after ten seconds instead of fifteen.
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(carrying.dropped);
      yield* TestClock.adjust("1 second");
      assert.include(sentIds((yield* Queue.take(calls)).request), next);
    }).pipe(Effect.scoped),
);

it.effect("fifty prompt writes in a row while requests are in flight all go out", () =>
  Effect.gen(function* () {
    const accepted = new Set<string>();
    const { channel, calls, sql } = yield* controlledChannel({
      types: [
        RelayMessageTypes.handling({
          definition: Grant,
          prompt: true,
          onAccepted: (message) => Effect.sync(() => void accepted.add(message.id)),
        }),
      ],
    });
    yield* answered(yield* Queue.take(calls));
    const ids: Array<string> = [];
    let inFlight = yield* Effect.succeed<Call | null>(null);
    for (let index = 0; index < 50; index++) {
      ids.push(
        yield* sql.withTransaction(
          channel.send({ type: Grant.type, key: `share-${index % 5}`, body: { text: `${index}` } }),
        ),
      );
      // Every other write lands while a request is out.
      if (index % 2 === 1) {
        if (inFlight !== null) yield* answered(inFlight);
        inFlight = yield* Queue.take(calls);
      }
    }
    if (inFlight !== null) yield* answered(inFlight);
    for (;;) {
      const outbox = yield* sql<{
        readonly n: number;
      }>`SELECT COUNT(*) AS n FROM fwai_message_outbox`;
      if (outbox[0]?.n === 0) break;
      yield* answered(yield* Queue.take(calls));
    }
    // A latest write replaces an unsent one: each key's last value reached the relay.
    for (let key = 0; key < 5; key++) assert.isTrue(accepted.has(ids[45 + key]!));
  }).pipe(Effect.scoped),
);

it.effect(
  "a prompt write in an uncommitted transaction while a request is in flight does not deadlock",
  () =>
    Effect.gen(function* () {
      const { channel, calls, sql } = yield* controlledChannel({
        types: [
          RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void }),
          RelayMessageTypes.handling({ definition: Grant, prompt: true }),
        ],
      });
      yield* answered(yield* Queue.take(calls));
      yield* channel.send({ type: Note.type, key: "n", body: { text: "n" } });
      const stuck = yield* Queue.take(calls);
      const grant = yield* sql.withTransaction(
        Effect.gen(function* () {
          const id = yield* channel.send({ type: Grant.type, key: "share", body: { text: "" } });
          // The round lets go of its request, then waits for this transaction's writer lock.
          yield* Deferred.await(stuck.dropped);
          yield* sql`UPDATE fwai_message_channel SET value = value WHERE name = 'seq'`;
          return id;
        }),
      );
      assert.include(sentIds((yield* Queue.take(calls)).request), grant);
    }).pipe(Effect.scoped),
);

it.effect("a prompt write during finish or store cuts neither short", () =>
  Effect.gen(function* () {
    for (const during of ["finish.beforeCommit", "store.beforeCommit"]) {
      yield* Effect.gen(function* () {
        const handled = yield* Queue.unbounded<string>();
        let armed: Effect.Effect<void> | null = null;
        const { channel, calls } = yield* controlledChannel({
          types: [
            RelayMessageTypes.handling({
              definition: Note,
              handle: (delivery) => Queue.offer(handled, delivery.id).pipe(Effect.asVoid),
            }),
            RelayMessageTypes.handling({ definition: Grant, prompt: true }),
          ],
          onPoint: (label) => {
            if (label !== during || armed === null) return Effect.void;
            const act = armed;
            armed = null;
            return act;
          },
        });
        yield* answered(yield* Queue.take(calls));
        const note = yield* channel.send({ type: Note.type, key: "n", body: { text: "n" } });
        const call = yield* Queue.take(calls);
        let grant = "";
        armed = channel.send({ type: Grant.type, key: "share", body: { text: "" } }).pipe(
          Effect.map((id) => void (grant = id)),
          Effect.orDie,
        );
        const delivery = deliveryOf(Note.type, "d");
        yield* answered(call, { receive: [delivery] });
        const next = yield* Queue.take(calls);
        assert.deepStrictEqual(sentIds(next.request), [grant]);
        assert.notInclude(sentIds(next.request), note);
        assert.deepStrictEqual(next.request.ack, [delivery.id]);
        assert.strictEqual(yield* Queue.take(handled), delivery.id);
      }).pipe(Effect.scoped);
    }
  }),
);

it.effect("catchUp syncs past `more`, then waits for the matching deliveries only", () =>
  Effect.gen(function* () {
    const gates = yield* makeGates;
    const { calls, catchUp } = yield* controlledChannel({
      types: [RelayMessageTypes.handling({ definition: Task, run: gates.run })],
    });
    yield* answered(yield* Queue.take(calls));
    const synced = yield* catchUp.synced.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
    const done = yield* Deferred.make<boolean>();
    yield* catchUp
      .catchUp((delivery) => delivery.key === "mine")
      .pipe(
        Effect.flatMap((result) => Deferred.succeed(done, result)),
        Effect.forkChild,
      );
    yield* answered(yield* Queue.take(calls), {
      receive: [deliveryOf(Task.type, "other")],
      more: true,
    });
    yield* answered(yield* Queue.take(calls), { receive: [deliveryOf(Task.type, "mine")] });
    const started = [yield* Queue.take(gates.started), yield* Queue.take(gates.started)];
    assert.deepStrictEqual(started.toSorted(), ["mine", "other"]);
    yield* TestClock.adjust("10 seconds");
    assert.isFalse(yield* Deferred.isDone(done));
    yield* gates.open("mine");
    assert.isTrue(yield* Deferred.await(done));
    assert.strictEqual((yield* Fiber.join(synced)).length, 2);
  }).pipe(Effect.scoped),
);

it.effect("catchUp is false without a binding, when the request fails, or after 30 seconds", () =>
  Effect.gen(function* () {
    const gates = yield* makeGates;
    const { calls, catchUp, bound } = yield* controlledChannel({
      types: [RelayMessageTypes.handling({ definition: Task, run: gates.run })],
    });
    yield* answered(yield* Queue.take(calls));
    const offline = yield* catchUp.catchUp(() => true).pipe(Effect.forkChild);
    yield* Deferred.succeed((yield* Queue.take(calls)).answer, { _tag: "Failed" });
    assert.isFalse(yield* Fiber.join(offline));
    yield* TestClock.adjust("1 second");
    yield* answered(yield* Queue.take(calls), { receive: [deliveryOf(Task.type, "stuck")] });
    assert.strictEqual(yield* Queue.take(gates.started), "stuck");
    const slow = yield* catchUp.catchUp(() => true).pipe(Effect.forkChild);
    yield* answered(yield* Queue.take(calls));
    yield* TestClock.adjust("30 seconds");
    assert.isFalse(yield* Fiber.join(slow));
    bound.current = null;
    assert.isFalse(yield* catchUp.catchUp(() => true));
  }).pipe(Effect.scoped),
);

it.effect("an answer that took longer than its timeout by the system clock is dropped", () =>
  Effect.gen(function* () {
    const base = yield* Effect.clockWith(Effect.succeed);
    let slept = 0;
    const millis = () => base.currentTimeMillisUnsafe() + slept;
    const wall = {
      ...base,
      currentTimeMillisUnsafe: millis,
      currentTimeMillis: Effect.sync(millis),
      currentTimeNanosUnsafe: () => BigInt(millis()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(millis()) * 1_000_000n),
      sleep: (duration: Duration.Duration) => base.sleep(duration),
    } as Clock.Clock;
    yield* Effect.gen(function* () {
      const handled = yield* Queue.unbounded<string>();
      const { calls, pending } = yield* controlledChannel({
        types: [
          RelayMessageTypes.handling({
            definition: Note,
            handle: (delivery) => Queue.offer(handled, delivery.id).pipe(Effect.asVoid),
          }),
        ],
      });
      const delivery = deliveryOf(Note.type, "d");
      // The computer slept for an hour with the request out; its timer never ran meanwhile.
      const first = yield* Queue.take(calls);
      slept += 60 * 60_000;
      yield* answered(first, { receive: [delivery] });
      yield* TestClock.adjust("1 second");
      const second = yield* Queue.take(calls);
      assert.deepStrictEqual([...second.request.ack], []);
      assert.deepStrictEqual(yield* pending(), []);
      yield* answered(second, { receive: [delivery] });
      assert.deepStrictEqual((yield* Queue.take(calls)).request.ack, [delivery.id]);
      assert.strictEqual(yield* Queue.take(handled), delivery.id);
    }).pipe(Effect.provideService(Clock.Clock, wall));
  }).pipe(Effect.scoped),
);
