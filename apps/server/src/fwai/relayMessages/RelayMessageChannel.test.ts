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
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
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
import createChannelTables from "../../persistence/fwai/Migrations/027_RelayMessages.ts";
import * as RelayMessageChannel from "./RelayMessageChannel.ts";
import { durableTransaction, type RelaySyncOutcome } from "./RelayMessageCore.ts";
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
