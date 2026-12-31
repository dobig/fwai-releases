import {
  defineRelayMessageType,
  type RelayClientSyncRequest,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelayClientSyncResponse } from "@t3tools/contracts/fwai/relayApi";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import {
  ClientSyncTransportFailure,
  make,
  operationHandler,
  type OperationOutcome,
} from "./clientSyncEngine.ts";

// Operations that wait for the network (chat messages written offline): queued without one,
// never sent while offline, resumed with the id and day they had, and taken back on request.

const DAY = 24 * 60 * 60;
const Queued = defineRelayMessageType({
  type: "test.queued",
  latest: false,
  maxTtlSeconds: DAY,
  body: Schema.Struct({ n: Schema.Number }),
});
const Online = defineRelayMessageType({
  type: "test.online",
  latest: false,
  maxTtlSeconds: 60,
  body: Schema.Struct({ n: Schema.Number }),
});

interface Exchange {
  readonly request: RelayClientSyncRequest;
  readonly reply: Deferred.Deferred<RelayClientSyncResponse, ClientSyncTransportFailure>;
}

const empty: RelayClientSyncResponse = { results: [], receive: [], unsupported: [], pending: [] };

const world = (
  input: {
    readonly wanted?: (n: number) => boolean;
    /** The old endpoint's answer to each call, in order; then accepted. */
    readonly legacy?: Array<OperationOutcome>;
  } = {},
) =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<Exchange>();
    let up = false;
    /** How often the engine asked for the network: once per send run, so a spin shows here. */
    const checks = { value: 0 };
    const told: Array<string> = [];
    const engine = yield* make({
      environment: "dev",
      online: Effect.sync(() => {
        checks.value += 1;
        return up;
      }),
      transport: (request) =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<RelayClientSyncResponse, ClientSyncTransportFailure>();
          yield* Queue.offer(requests, { request, reply });
          return yield* Deferred.await(reply);
        }),
      operations: [
        operationHandler({
          definition: Queued,
          ttlSeconds: DAY,
          queueOffline: true,
          // As chat: both paths dedupe it, so the old one may take it after any send.
          legacyAfterUnknown: true,
          ...(input.wanted === undefined
            ? {}
            : {
                stillWanted: ({ body }: { readonly body: { readonly n: number } }) =>
                  Effect.succeed(input.wanted!(body.n)),
              }),
          attempted: (id) => Effect.sync(() => void told.push(`attempted:${id}`)),
          unanswered: (id) => Effect.sync(() => void told.push(`unanswered:${id}`)),
          legacy: ({ body }) =>
            Effect.sync((): OperationOutcome => {
              told.push(`legacy:${body.n}`);
              return input.legacy?.shift() ?? { _tag: "Accepted" };
            }),
        }),
        operationHandler({
          definition: Online,
          legacy: () => Effect.succeed<OperationOutcome>({ _tag: "Accepted" }),
        }),
      ],
    });
    yield* engine.setAccount("acct-a");
    const noRequest = Effect.gen(function* () {
      yield* engine.idle;
      expect(yield* Queue.size(requests)).toBe(0);
    });
    const goOnline = Effect.sync(() => void (up = true)).pipe(
      Effect.andThen(engine.wake("network")),
    );
    const goOffline = Effect.sync(() => void (up = false));
    /** Runs of the send line while every fiber goes on for a while; `idle` may hang on a spin. */
    const runsMeanwhile = Effect.gen(function* () {
      const before = checks.value;
      for (let step = 0; step < 200; step += 1) yield* Effect.yieldNow;
      return checks.value - before;
    });
    return { engine, requests, noRequest, goOnline, goOffline, told, runsMeanwhile };
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto));

describe("client sync operations that wait for the network", () => {
  it.effect("are queued offline, never sent until the network is back, then sent once", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const outcome = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
      // An online operation is still refused at once.
      expect(yield* w.engine.send({ type: Online.type, key: "k", body: { n: 2 } })).toEqual({
        _tag: "Offline",
      });
      yield* w.noRequest;
      yield* TestClock.adjust("10 minutes");
      yield* w.noRequest;

      yield* w.goOnline;
      const exchange = yield* Queue.take(w.requests);
      const [sent] = exchange.request.send as ReadonlyArray<{ id: string; ttlSeconds: number }>;
      expect(sent!.ttlSeconds).toBe(DAY - 10 * 60);
      expect(w.told).toEqual([`attempted:${sent!.id}`]);
      yield* Deferred.succeed(exchange.reply, {
        ...empty,
        results: [{ id: sent!.id as never, data: { seq: 4 } }],
      });
      expect(yield* outcome).toEqual({ _tag: "Accepted", data: { seq: 4 } });
      yield* w.noRequest;
    }),
  );

  it.effect("resume with the id and day they had; a clock set back never adds to it", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const now = yield* Clock.currentTimeMillis;
      const id = "00000000-0000-4000-8000-000000000001";
      const later = "00000000-0000-4000-8000-000000000002";
      const first = yield* w.engine.submit({
        type: Queued.type,
        key: "c1",
        body: { n: 1 },
        resume: { id, createdAt: now - 60 * 60 * 1_000 },
      });
      const second = yield* w.engine.submit({
        type: Queued.type,
        key: "c2",
        body: { n: 2 },
        resume: { id: later, createdAt: now + 7 * DAY * 1_000 },
      });
      yield* w.goOnline;
      const exchange = yield* Queue.take(w.requests);
      expect(
        (exchange.request.send as ReadonlyArray<{ id: string; ttlSeconds: number }>).map(
          (message) => [message.id, message.ttlSeconds],
        ),
      ).toEqual([
        [id, DAY - 60 * 60],
        [later, DAY],
      ]);
      // No answer: told unanswered, and sent again with the same ids.
      yield* Deferred.fail(exchange.reply, new ClientSyncTransportFailure({ reason: "failed" }));
      yield* w.engine.idle;
      expect(w.told.filter((entry) => entry.startsWith("unanswered:"))).toEqual([
        `unanswered:${id}`,
        `unanswered:${later}`,
      ]);
      // Backing off: the retry waits for its time, never for a poll.
      yield* TestClock.adjust("2 seconds");
      const again = yield* Queue.take(w.requests);
      expect((again.request.send as ReadonlyArray<{ id: string }>).map((m) => m.id)).toEqual([
        id,
        later,
      ]);
      yield* Deferred.succeed(again.reply, {
        ...empty,
        results: [{ id: id as never }, { id: later as never }],
      });
      expect([yield* first, yield* second]).toEqual([{ _tag: "Accepted" }, { _tag: "Accepted" }]);
    }),
  );

  it.effect("a withdrawn one is never sent; one out now cannot be withdrawn", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const gone = yield* w.engine.submit({
        type: Queued.type,
        key: "c1",
        body: { n: 1 },
        resume: { id: "00000000-0000-4000-8000-000000000003", createdAt: 0 },
      });
      expect(yield* w.engine.withdraw("00000000-0000-4000-8000-000000000003")).toBe(true);
      expect(yield* gone).toEqual({ _tag: "Withdrawn" });
      const kept = yield* w.engine.submit({
        type: Queued.type,
        key: "c1",
        body: { n: 2 },
        resume: { id: "00000000-0000-4000-8000-000000000004", createdAt: 0 },
      });
      yield* w.goOnline;
      const exchange = yield* Queue.take(w.requests);
      expect(exchange.request.send).toHaveLength(1);
      expect(yield* w.engine.withdraw("00000000-0000-4000-8000-000000000004")).toBe(false);
      yield* Deferred.succeed(exchange.reply, {
        ...empty,
        results: [{ id: "00000000-0000-4000-8000-000000000004" as never }],
      });
      expect(yield* kept).toEqual({ _tag: "Accepted" });
    }),
  );

  it.effect("one its feature no longer wants (taken back in another tab) is withdrawn unsent", () =>
    Effect.gen(function* () {
      const w = yield* world({ wanted: (n) => n !== 1 });
      const unwanted = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
      const wanted = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 2 } });
      yield* w.goOnline;
      const exchange = yield* Queue.take(w.requests);
      const sent = exchange.request.send as ReadonlyArray<{ id: string; body: { n: number } }>;
      expect(sent.map((message) => message.body.n)).toEqual([2]);
      expect(yield* unwanted).toEqual({ _tag: "Withdrawn" });
      yield* Deferred.succeed(exchange.reply, {
        ...empty,
        results: [{ id: sent[0]!.id as never }],
      });
      expect(yield* wanted).toEqual({ _tag: "Accepted" });
    }),
  );

  it.effect("a failed send, then no network: the line waits for the wake, never spins", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.goOnline;
      const outcome = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
      const first = yield* Queue.take(w.requests);
      yield* w.goOffline;
      yield* Deferred.fail(first.reply, new ClientSyncTransportFailure({ reason: "failed" }));
      // Past the backoff, still offline: nothing goes out and the engine settles.
      yield* TestClock.adjust("10 minutes");
      yield* w.noRequest;
      yield* w.goOnline;
      const again = yield* Queue.take(w.requests);
      const [sent] = again.request.send as ReadonlyArray<{ id: string }>;
      yield* Deferred.succeed(again.reply, { ...empty, results: [{ id: sent!.id as never }] });
      expect(yield* outcome).toEqual({ _tag: "Accepted" });
    }),
  );

  it.effect("an online operation not sent yet when the network goes is told so, not kept", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.goOnline;
      const queued = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
      const first = yield* Queue.take(w.requests);
      // Submitted while the line is busy, then the network goes before it is sent.
      const online = yield* w.engine.submit({ type: Online.type, key: "k", body: { n: 2 } });
      yield* w.goOffline;
      yield* Deferred.fail(first.reply, new ClientSyncTransportFailure({ reason: "failed" }));
      expect(yield* online).toEqual({ _tag: "Offline" });
      yield* TestClock.adjust("10 minutes");
      yield* w.noRequest;
      yield* w.goOnline;
      const again = yield* Queue.take(w.requests);
      const [sent] = again.request.send as ReadonlyArray<{ id: string }>;
      yield* Deferred.succeed(again.reply, { ...empty, results: [{ id: sent!.id as never }] });
      expect(yield* queued).toEqual({ _tag: "Accepted" });
    }),
  );

  it.effect(
    "the old endpoint keeps a conversation's order, is told each attempt and retries alone",
    () =>
      Effect.gen(function* () {
        const w = yield* world({ legacy: [{ _tag: "Unknown" }] });
        yield* w.goOnline;
        const one = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
        const two = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 2 } });
        const other = yield* w.engine.submit({ type: Queued.type, key: "c2", body: { n: 3 } });
        const exchange = yield* Queue.take(w.requests);
        const ids = (exchange.request.send as ReadonlyArray<{ id: string }>).map((m) => m.id);
        // An older relay: everything goes the old way.
        yield* Deferred.fail(
          exchange.reply,
          new ClientSyncTransportFailure({ reason: "not_found" }),
        );
        yield* w.engine.idle;
        // The first went unanswered: the second of its conversation waits; another goes.
        expect(w.told).toEqual([
          `attempted:${ids[0]}`,
          `attempted:${ids[1]}`,
          `attempted:${ids[2]}`,
          `attempted:${ids[0]}`,
          "legacy:1",
          `unanswered:${ids[0]}`,
          `attempted:${ids[2]}`,
          "legacy:3",
        ]);
        expect(yield* other).toEqual({ _tag: "Accepted" });
        // Its backoff is its own: another conversation's new message goes at once.
        const later = yield* w.engine.submit({ type: Queued.type, key: "c2", body: { n: 4 } });
        expect(yield* later).toEqual({ _tag: "Accepted" });
        expect(w.told.filter((entry) => entry.startsWith("legacy:"))).toEqual([
          "legacy:1",
          "legacy:3",
          "legacy:4",
        ]);
        // Retried after its backoff, by a timer of its own, and the second goes after it.
        yield* TestClock.adjust("2 seconds");
        yield* w.engine.idle;
        expect(w.told.slice(-4)).toEqual([
          `attempted:${ids[0]}`,
          "legacy:1",
          `attempted:${ids[1]}`,
          "legacy:2",
        ]);
        expect([yield* one, yield* two]).toEqual([{ _tag: "Accepted" }, { _tag: "Accepted" }]);
        yield* w.noRequest;
      }),
  );

  it.effect("a type the relay does not take keeps its order the old way too", () =>
    Effect.gen(function* () {
      const w = yield* world({ legacy: [{ _tag: "Unknown" }] });
      yield* w.goOnline;
      const one = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
      const two = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 2 } });
      const exchange = yield* Queue.take(w.requests);
      const ids = (exchange.request.send as ReadonlyArray<{ id: string }>).map((m) => m.id);
      yield* Deferred.succeed(exchange.reply, {
        ...empty,
        results: ids.map((id) => ({ id: id as never, refused: "unsupported" as const })),
      });
      yield* w.engine.idle;
      expect(w.told.filter((entry) => entry.startsWith("legacy:"))).toEqual(["legacy:1"]);
      expect(w.told.at(-1)).toBe(`unanswered:${ids[0]}`);
      yield* TestClock.adjust("2 seconds");
      yield* w.engine.idle;
      expect(w.told.filter((entry) => entry.startsWith("legacy:"))).toEqual([
        "legacy:1",
        "legacy:1",
        "legacy:2",
      ]);
      expect([yield* one, yield* two]).toEqual([{ _tag: "Accepted" }, { _tag: "Accepted" }]);
      // Never on the channel again this run.
      yield* w.noRequest;
    }),
  );

  it.effect("a conversation that fails twice waits for its first message, without spinning", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const one = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
      const two = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 2 } });
      yield* w.goOnline;
      const both = yield* Queue.take(w.requests);
      expect(both.request.send).toHaveLength(2);
      const failed = new ClientSyncTransportFailure({ reason: "failed" });
      yield* Deferred.fail(both.reply, failed);
      yield* TestClock.adjust("1 second");
      const head = yield* Queue.take(w.requests);
      const [first] = head.request.send as ReadonlyArray<{ id: string }>;
      expect(head.request.send).toHaveLength(1);
      yield* Deferred.fail(head.reply, failed);
      // The second's backoff ran out with the first's; only the first's new one counts.
      yield* w.noRequest;
      yield* TestClock.adjust("2 seconds");
      const again = yield* Queue.take(w.requests);
      expect((again.request.send as ReadonlyArray<{ id: string }>).map((m) => m.id)).toEqual([
        first!.id,
      ]);
      yield* Deferred.succeed(again.reply, { ...empty, results: [{ id: first!.id as never }] });
      expect(yield* one).toEqual({ _tag: "Accepted" });
      const next = yield* Queue.take(w.requests);
      const [second] = next.request.send as ReadonlyArray<{ id: string }>;
      yield* Deferred.succeed(next.reply, { ...empty, results: [{ id: second!.id as never }] });
      expect(yield* two).toEqual({ _tag: "Accepted" });
    }),
  );

  it.effect("an account change drops them unsent", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const outcome = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
      const waiting = yield* Effect.forkChild(outcome);
      yield* w.engine.setAccount("acct-b");
      expect(yield* Fiber.join(waiting)).toEqual({ _tag: "Dropped" });
      yield* w.goOnline;
      yield* w.noRequest;
    }),
  );

  it.effect(
    "a key's backoff that ends inside the rate limit waits for the limit, never spins",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        yield* w.goOnline;
        const one = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
        const first = yield* Queue.take(w.requests);
        yield* Deferred.fail(first.reply, new ClientSyncTransportFailure({ reason: "failed" }));
        yield* w.engine.idle;
        // c1 waits until 1 s; c2 goes at 0.5 s and meets a 5 s rate limit.
        yield* TestClock.adjust("500 millis");
        const two = yield* w.engine.submit({ type: Queued.type, key: "c2", body: { n: 2 } });
        const limited = yield* Queue.take(w.requests);
        expect(limited.request.send).toHaveLength(1);
        yield* Deferred.succeed(limited.reply, { ...empty, retryAfter: 5 });
        yield* w.engine.idle;
        yield* TestClock.adjust("500 millis");
        expect(yield* w.runsMeanwhile).toBeLessThanOrEqual(1);
        yield* w.noRequest;
        yield* TestClock.adjust("4 seconds");
        yield* w.noRequest;
        yield* TestClock.adjust("500 millis");
        const both = yield* Queue.take(w.requests);
        const sent = both.request.send as ReadonlyArray<{ id: string; body: { n: number } }>;
        expect(sent.map((message) => message.body.n)).toEqual([1, 2]);
        yield* Deferred.succeed(both.reply, {
          ...empty,
          results: sent.map((message) => ({ id: message.id as never })),
        });
        expect([yield* one, yield* two]).toEqual([{ _tag: "Accepted" }, { _tag: "Accepted" }]);
      }),
  );

  it.effect("offline, a held message past its backoff never spins the line for another", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.goOnline;
      const queued = yield* w.engine.submit({ type: Queued.type, key: "c1", body: { n: 1 } });
      const online = yield* w.engine.submit({ type: Online.type, key: "k", body: { n: 2 } });
      const first = yield* Queue.take(w.requests);
      expect(first.request.send).toHaveLength(2);
      const failed = new ClientSyncTransportFailure({ reason: "failed" });
      yield* Deferred.fail(first.reply, failed);
      yield* w.engine.idle;
      yield* w.goOffline;
      // Both backoffs end: the online one, sent before, goes again; the held message waits.
      yield* TestClock.adjust("1 second");
      const retried = yield* Queue.take(w.requests);
      expect((retried.request.send as ReadonlyArray<{ type: string }>).map((m) => m.type)).toEqual([
        Online.type,
      ]);
      yield* Deferred.fail(retried.reply, failed);
      expect(yield* w.runsMeanwhile).toBeLessThanOrEqual(1);
      yield* w.noRequest;
      yield* w.goOnline;
      const both = yield* Queue.take(w.requests);
      const sent = both.request.send as ReadonlyArray<{ id: string }>;
      expect(sent).toHaveLength(2);
      yield* Deferred.succeed(both.reply, {
        ...empty,
        results: sent.map((message) => ({ id: message.id as never })),
      });
      expect([yield* queued, yield* online]).toEqual([{ _tag: "Accepted" }, { _tag: "Accepted" }]);
    }),
  );
});
