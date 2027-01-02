import {
  RELAY_CLIENT_SYNC_MAX_HAVE,
  RELAY_MESSAGES_MAX_BODY_BYTES,
  RelayClientIncrementalPos,
  defineRelayClientTopic,
  defineRelayMessageType,
  withRelaySyncReason,
  type RelayClientSyncRequest,
  type RelayClientSyncResponse,
} from "@t3tools/contracts/fwai/relayApi";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as Tracer from "effect/Tracer";

import {
  ClientSyncTransportFailure,
  make,
  operationHandler,
  topicHandler,
  type ClientSyncEngineOptions,
  type OperationOutcome,
} from "./clientSyncEngine.ts";
import { CLIENT_SYNC_DEV_ONLY } from "../testkit/fwaiFeatureStages.ts";

// The engine against a transport the test answers by hand. Each `take` waits for the request the
// engine makes next; `idle` drains it before a check that no request went out.

const List = defineRelayClientTopic({
  topic: "test.list",
  kind: "whole",
  body: Schema.Struct({ v: Schema.Number, secret: Schema.optionalKey(Schema.String) }),
});
const Log = defineRelayClientTopic({
  topic: "test.log",
  kind: "incremental",
  body: Schema.Struct({ entries: Schema.Array(Schema.Number) }),
  pos: RelayClientIncrementalPos,
});
const SetValue = defineRelayMessageType({
  type: "test.set",
  latest: false,
  maxTtlSeconds: 60,
  body: Schema.Struct({ v: Schema.Number, secret: Schema.optionalKey(Schema.String) }),
});
const Chat = defineRelayMessageType({
  type: "test.chat",
  latest: false,
  maxTtlSeconds: 24 * 60 * 60,
  body: Schema.Struct({ clientMessageId: Schema.String }),
});

interface Exchange {
  readonly request: RelayClientSyncRequest;
  readonly reply: Deferred.Deferred<RelayClientSyncResponse, ClientSyncTransportFailure>;
}

const empty: RelayClientSyncResponse = { results: [], receive: [], unsupported: [], pending: [] };

const world = (overrides: Partial<ClientSyncEngineOptions> = {}) =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<Exchange>();
    const list = new Map<string, number>();
    const log: Array<number> = [];
    const legacy: Array<string> = [];
    let logAfter = 0;
    const options: ClientSyncEngineOptions = {
      environment: "dev",
      transport: (request) =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<RelayClientSyncResponse, ClientSyncTransportFailure>();
          yield* Queue.offer(requests, { request, reply });
          return yield* Deferred.await(reply);
        }),
      topics: [
        topicHandler({
          definition: List,
          apply: ({ key, body }) => Effect.sync(() => void list.set(key, body.v)),
          gone: (key) => Effect.sync(() => void list.delete(key)),
          legacy: (key) => Effect.sync(() => void legacy.push(`read:${List.topic}:${key}`)),
        }),
        topicHandler({
          definition: Log,
          position: () => Effect.sync(() => ({ after: logAfter, changedAfter: 0 })),
          apply: ({ body, pos }) =>
            Effect.sync(() => {
              log.push(...body.entries);
              logAfter = pos?.after ?? logAfter;
            }),
          gone: () => Effect.void,
          legacy: (key) => Effect.sync(() => void legacy.push(`read:${Log.topic}:${key}`)),
        }),
      ],
      operations: [
        operationHandler({
          definition: SetValue,
          affects: () => [{ topic: List.topic, key: "" }],
          legacy: ({ body }) =>
            Effect.sync((): OperationOutcome => {
              legacy.push(`set:${body.v}`);
              list.set("", body.v);
              return { _tag: "Accepted" };
            }),
        }),
        operationHandler({
          definition: Chat,
          ttlSeconds: 24 * 60 * 60,
          legacyAfterUnknown: true,
          legacy: ({ body }) =>
            Effect.sync((): OperationOutcome => {
              legacy.push(`chat:${body.clientMessageId}`);
              return { _tag: "Accepted" };
            }),
        }),
      ],
      ...overrides,
    };
    const engine = yield* make(options);
    yield* engine.setAccount("acct-a");
    const take = Queue.take(requests);
    const answer = (exchange: Exchange, response: Partial<RelayClientSyncResponse>) =>
      Deferred.succeed(exchange.reply, { ...empty, ...response });
    const fail = (exchange: Exchange, reason: ClientSyncTransportFailure["reason"]) =>
      Deferred.fail(exchange.reply, new ClientSyncTransportFailure({ reason }));
    const noRequest = Effect.gen(function* () {
      yield* engine.idle;
      expect(yield* Queue.size(requests)).toBe(0);
    });
    return {
      engine,
      take,
      answer,
      fail,
      noRequest,
      requests,
      list,
      log,
      legacy,
      setLogAfter: (value: number) => {
        logAfter = value;
      },
    };
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto));

const listItem = { topic: List.topic, key: "" };
const logItem = { topic: Log.topic, key: "c1" };
const idOf = (exchange: Exchange, index = 0) =>
  (exchange.request.send[index] as { readonly id: string }).id;

describe("with nothing registered", () => {
  it.effect("start, foreground and reconnect never call the new endpoint", () =>
    Effect.gen(function* () {
      const w = yield* world({ topics: [], operations: [] });
      yield* w.engine.wake("start");
      yield* w.engine.wake("foreground");
      yield* w.engine.wake("network");
      yield* w.engine.pushConnected;
      yield* w.engine.wake("fallback");
      yield* w.engine.setAccount("acct-b");
      yield* w.engine.wake("start");
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );

  it.effect("registered topics nobody follows send nothing either", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.wake("start");
      yield* w.engine.pushConnected;
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );
});

describe("the clientSync switch", () => {
  it.effect.each(["staging", "prod"] as const)(
    "open on %s with the shipped table, a followed topic reads on the channel",
    (environment) =>
      Effect.gen(function* () {
        const w = yield* world({ environment });
        expect(w.engine.open).toBe(true);
        yield* w.engine.follow(listItem);
        const first = yield* w.take;
        expect(first.request.have).toEqual([{ topic: List.topic, key: "" }]);
        yield* w.answer(first, {});
        yield* w.engine.idle;
        expect(w.legacy).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("closed, followed topics and operations go the old way without a request", () =>
    Effect.gen(function* () {
      const w = yield* world({ environment: "prod", stages: CLIENT_SYNC_DEV_ONLY });
      yield* w.engine.follow(listItem);
      yield* w.engine.wake("foreground");
      const outcome = yield* w.engine.send({ type: SetValue.type, key: "k", body: { v: 1 } });
      expect(outcome).toEqual({ _tag: "Accepted" });
      yield* w.noRequest;
      expect(w.legacy).toEqual([`read:${List.topic}:`, `read:${List.topic}:`, "set:1"]);
    }).pipe(Effect.scoped),
  );
});

describe("whole topics", () => {
  it.effect("keep the relay's digest only for content a read wrote", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      const first = yield* w.take;
      expect(first.request.have).toEqual([{ topic: List.topic, key: "" }]);
      yield* w.answer(first, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      yield* w.engine.idle;
      expect(w.list.get("")).toBe(1);

      yield* w.engine.wake("foreground");
      const second = yield* w.take;
      expect(second.request.have).toEqual([{ ...listItem, pos: "p1" }]);
      yield* w.answer(second, {});

      // A versioned push changed it: the digest no longer describes what is held.
      yield* w.engine.push(
        listItem,
        Effect.sync(() => void w.list.set("", 2)),
      );
      yield* w.engine.wake("foreground");
      const third = yield* w.take;
      expect(third.request.have).toEqual([listItem]);
      yield* w.answer(third, {});
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );

  it.effect("a read overtaken by an operation on the other line is dropped and asked again", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      yield* w.answer(yield* w.take, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      yield* w.engine.idle;

      yield* w.engine.hint(listItem);
      const read = yield* w.take;
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 3 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const send = yield* w.take;
      expect(send.request.have).toEqual([listItem]);
      yield* w.answer(send, {
        results: [{ id: idOf(send) }],
        receive: [{ ...listItem, pos: "p3", body: { v: 3 } }],
      });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
      // The read left before the operation and its push was lost: it must not win.
      yield* w.answer(read, { receive: [{ ...listItem, pos: "p2", body: { v: 2 } }] });
      const again = yield* w.take;
      expect(w.list.get("")).toBe(3);
      expect(again.request.have).toEqual([listItem]);
      yield* w.answer(again, { receive: [{ ...listItem, pos: "p3", body: { v: 3 } }] });
      yield* w.noRequest;
      expect(w.list.get("")).toBe(3);
    }).pipe(Effect.scoped),
  );
});

describe("incremental topics", () => {
  it.effect("a push during a read waits for the read and then applies in order", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(logItem);
      const read = yield* w.take;
      expect(read.request.have).toEqual([{ ...logItem, pos: { after: 0, changedAfter: 0 } }]);
      yield* w.engine.push(
        logItem,
        Effect.sync(() => void w.log.push(5)),
      );
      expect(w.log).toEqual([]);
      yield* w.answer(read, {
        receive: [
          { ...logItem, pos: { after: 4, changedAfter: 0 }, body: { entries: [1, 2, 3, 4] } },
        ],
      });
      yield* w.engine.idle;
      expect(w.log).toEqual([1, 2, 3, 4, 5]);
    }).pipe(Effect.scoped),
  );

  it.effect("a push buffered during a failed read still applies", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(logItem);
      const read = yield* w.take;
      yield* w.engine.push(
        logItem,
        Effect.sync(() => void w.log.push(5)),
      );
      yield* w.fail(read, "failed");
      yield* w.engine.idle;
      expect(w.log).toEqual([5]);
    }).pipe(Effect.scoped),
  );

  it.effect("pending items are asked again at once, failed ones after a backoff", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(logItem);
      const first = yield* w.take;
      yield* w.answer(first, {
        receive: [{ ...logItem, pos: { after: 2, changedAfter: 0 }, body: { entries: [1, 2] } }],
        pending: [logItem],
      });
      const second = yield* w.take;
      expect(second.request.have).toEqual([{ ...logItem, pos: { after: 2, changedAfter: 0 } }]);
      yield* w.answer(second, { pending: [{ ...logItem, failed: true }] });
      yield* w.noRequest;
      yield* w.engine.idle;
      yield* TestClock.adjust("1 second");
      const third = yield* w.take;
      expect(third.request.have).toHaveLength(1);
      yield* w.answer(third, {});
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );
});

describe("account changes", () => {
  it.effect("a response for the old account is dropped, even for the same item", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      const read = yield* w.take;
      expect(read.request.account).toBe("acct-a");
      yield* w.engine.setAccount("acct-b");
      yield* w.engine.follow(listItem);
      // One read at a time: the new account's goes out once the old one's returns, and that one
      // must not be written although the same item is followed again.
      yield* w.answer(read, { receive: [{ ...listItem, pos: "pa", body: { v: 100 } }] });
      const forB = yield* w.take;
      expect(forB.request.account).toBe("acct-b");
      expect(forB.request.have).toEqual([listItem]);
      expect(w.list.has("")).toBe(false);
      yield* w.answer(forB, { receive: [{ ...listItem, pos: "pb", body: { v: 7 } }] });
      yield* w.engine.idle;
      expect(w.list.get("")).toBe(7);
    }).pipe(Effect.scoped),
  );

  it.effect("queued operations are dropped and never sent for the new account", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 1 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const sent = yield* w.take;
      yield* w.engine.setAccount("acct-b");
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Dropped" });
      yield* w.answer(sent, {});
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );
});

describe("operations", () => {
  it.effect("a key's next operation waits until the one before has a conclusion", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const one = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 1 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* w.take;
      const two = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 2 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* w.answer(first, {});
      yield* w.engine.idle;
      yield* TestClock.adjust("1 second");
      const resend = yield* w.take;
      expect(resend.request.send).toHaveLength(1);
      expect(idOf(resend)).toBe(idOf(first));
      yield* w.answer(resend, { results: [{ id: idOf(resend) }] });
      expect(yield* Fiber.join(one)).toEqual({ _tag: "Accepted" });
      const next = yield* w.take;
      expect((next.request.send[0] as { readonly body: unknown }).body).toEqual({ v: 2 });
      yield* w.answer(next, { results: [{ id: idOf(next), refused: "denied" }] });
      expect(yield* Fiber.join(two)).toEqual({ _tag: "Refused", code: "denied" });
    }).pipe(Effect.scoped),
  );

  it.effect("past its ttl it is sent again with the same id and ttl 0 until it has a receipt", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 1 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* w.take;
      expect((first.request.send[0] as { readonly ttlSeconds: number }).ttlSeconds).toBe(60);
      let last = first;
      for (let round = 0; round < 8; round++) {
        yield* w.fail(last, "failed");
        yield* w.engine.idle;
        yield* TestClock.adjust("60 seconds");
        last = yield* w.take;
        expect(idOf(last)).toBe(idOf(first));
      }
      expect((last.request.send[0] as { readonly ttlSeconds: number }).ttlSeconds).toBe(0);
      yield* w.answer(last, { results: [{ id: idOf(last), refused: "expired" }] });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Refused", code: "expired" });
    }).pipe(Effect.scoped),
  );

  it.effect("a rate limit's hint holds the resend back", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 1 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* w.take;
      yield* w.answer(first, { retryAfter: 10 });
      yield* w.engine.idle;
      yield* TestClock.adjust("9 seconds");
      yield* w.noRequest;
      yield* w.engine.idle;
      yield* TestClock.adjust("1 second");
      const again = yield* w.take;
      expect(idOf(again)).toBe(idOf(first));
      yield* w.answer(again, { results: [{ id: idOf(again) }] });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
    }).pipe(Effect.scoped),
  );

  it.effect("offline, an operation is not kept", () =>
    Effect.gen(function* () {
      const w = yield* world({ online: Effect.succeed(false) });
      const outcome = yield* w.engine.send({ type: SetValue.type, key: "k", body: { v: 1 } });
      expect(outcome).toEqual({ _tag: "Offline" });
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );
});

describe("an older relay (404)", () => {
  it.effect(
    "an operation the relay never saw goes the old way; one sent without answer is unknown",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const unknown = yield* w.engine
          .send({ type: SetValue.type, key: "a", body: { v: 1 } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const first = yield* w.take;
        yield* w.fail(first, "failed");
        yield* w.engine.idle;
        yield* TestClock.adjust("1 second");
        const retry = yield* w.take;
        const fresh = yield* w.engine
          .send({ type: SetValue.type, key: "b", body: { v: 2 } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const chat = yield* w.engine
          .send({ type: Chat.type, key: "c", body: { clientMessageId: "m1" } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* w.fail(retry, "not_found");
        expect(yield* Fiber.join(unknown)).toEqual({ _tag: "Unknown" });
        expect(yield* Fiber.join(fresh)).toEqual({ _tag: "Accepted" });
        expect(yield* Fiber.join(chat)).toEqual({ _tag: "Accepted" });
        expect(w.legacy).toEqual(["set:2", "chat:m1"]);
        yield* w.noRequest;
      }).pipe(Effect.scoped),
  );

  it.effect("an inconclusive chat send may still go the old way: both paths dedupe it", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const chat = yield* w.engine
        .send({ type: Chat.type, key: "c", body: { clientMessageId: "m1" } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* w.fail(yield* w.take, "failed");
      yield* w.engine.idle;
      yield* TestClock.adjust("1 second");
      yield* w.fail(yield* w.take, "not_found");
      expect(yield* Fiber.join(chat)).toEqual({ _tag: "Accepted" });
      expect(w.legacy).toEqual(["chat:m1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads go the old way until the push channel reconnects", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      yield* w.fail(yield* w.take, "not_found");
      yield* w.engine.idle;
      expect(w.legacy).toEqual([`read:${List.topic}:`]);
      yield* w.engine.wake("foreground");
      yield* w.noRequest;
      expect(w.legacy).toHaveLength(2);
      yield* w.engine.pushConnected;
      const retry = yield* w.take;
      yield* w.answer(retry, { receive: [{ ...listItem, pos: "p", body: { v: 1 } }] });
      yield* w.engine.idle;
      expect(w.list.get("")).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("an unsupported topic goes the old way on its own", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      yield* w.engine.follow(logItem);
      const first = yield* w.take;
      yield* w.answer(first, {
        unsupported: [List.topic],
        receive: [{ ...logItem, pos: { after: 1, changedAfter: 0 }, body: { entries: [1] } }],
      });
      yield* w.engine.idle;
      expect(w.legacy).toEqual([`read:${List.topic}:`]);
      expect(w.log).toEqual([1]);
      yield* w.engine.wake("foreground");
      const second = yield* w.take;
      expect(second.request.have.map((item) => item.topic)).toEqual([Log.topic]);
    }).pipe(Effect.scoped),
  );
});

describe("the push channel connecting", () => {
  it.effect("during a read, one more read follows it", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      const first = yield* w.take;
      yield* w.engine.pushConnected;
      yield* w.engine.wake("foreground");
      yield* w.answer(first, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      const after = yield* w.take;
      expect(after.request.have).toEqual([{ ...listItem, pos: "p1" }]);
      yield* w.answer(after, {});
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );
});

describe("logs and spans", () => {
  it.effect("carry no bodies", () =>
    Effect.gen(function* () {
      const logged: Array<string> = [];
      const recorded: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          recorded.push(span);
          return span;
        },
      });
      yield* Effect.gen(function* () {
        const w = yield* world();
        yield* w.engine.follow(listItem);
        yield* w.answer(yield* w.take, {
          receive: [{ ...listItem, pos: "p", body: { v: 1, secret: "s3cr3t-body" } }],
        });
        const sending = yield* w.engine
          .send({ type: SetValue.type, key: "k", body: { v: 2, secret: "s3cr3t-body" } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* w.fail(yield* w.take, "failed");
        yield* w.engine.idle;
        yield* TestClock.adjust("1 second");
        yield* w.fail(yield* w.take, "not_found");
        expect(Exit.isSuccess(yield* Fiber.await(sending))).toBe(true);
        yield* w.engine.idle;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Logger.layer([
            Logger.make((options) => void logged.push(JSON.stringify(options.message))),
          ]),
        ),
        Effect.provideService(Tracer.Tracer, tracer),
      );
      const spans = recorded.flatMap((span) =>
        [...span.attributes].map(([key, value]) => `${span.name} ${key}=${String(value)}`),
      );
      expect(recorded.some((span) => span.name === "ClientSyncEngine.send")).toBe(true);
      expect([...logged, ...spans].filter((line) => line.includes("s3cr3t-body"))).toEqual([]);
    }),
  );
});

describe("review cases", () => {
  it.effect("two operations of one batch on the same item still get its read-back", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      yield* w.answer(yield* w.take, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      yield* w.engine.idle;
      // Both go out together: the line is busy with an earlier one until they are queued.
      const first = yield* w.engine
        .send({ type: SetValue.type, key: "other", body: { v: 0 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const busy = yield* w.take;
      const two = yield* Effect.forEach([2, 3], (v) =>
        w.engine
          .send({ type: SetValue.type, key: "k", body: { v } })
          .pipe(Effect.forkChild({ startImmediately: true })),
      );
      yield* w.answer(busy, {
        results: [{ id: idOf(busy) }],
        receive: [{ ...listItem, pos: "p0", body: { v: 0 } }],
      });
      expect(yield* Fiber.join(first)).toEqual({ _tag: "Accepted" });
      const batch = yield* w.take;
      expect(batch.request.send).toHaveLength(2);
      yield* w.answer(batch, {
        results: [{ id: idOf(batch, 0) }, { id: idOf(batch, 1) }],
        receive: [{ ...listItem, pos: "p3", body: { v: 3 } }],
      });
      yield* Effect.forEach(two, Fiber.join);
      yield* w.noRequest;
      expect(w.list.get("")).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.effect("a read-back the old endpoint overtook is not applied", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      yield* w.answer(yield* w.take, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      yield* w.engine.idle;
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 9 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const send = yield* w.take;
      // The relay read the item before the old endpoint wrote it.
      yield* w.answer(send, {
        results: [{ id: idOf(send), refused: "unsupported" }],
        receive: [{ ...listItem, pos: "p1b", body: { v: 1 } }],
      });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
      // The first read again goes out at once; only repeated ones back off.
      const again = yield* w.take;
      expect(w.list.get("")).toBe(9);
      expect(again.request.have).toEqual([listItem]);
      yield* w.answer(again, { receive: [{ ...listItem, pos: "p9", body: { v: 9 } }] });
      yield* w.engine.idle;
      expect(w.list.get("")).toBe(9);
    }).pipe(Effect.scoped),
  );

  it.effect("an account change while a feature's apply waits drops the rest of the response", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const applied: Array<string> = [];
      const w = yield* world({
        topics: [
          topicHandler({
            definition: List,
            apply: ({ body }) =>
              Effect.gen(function* () {
                applied.push(`list:${body.v}`);
                yield* Deferred.await(gate);
              }),
            gone: () => Effect.void,
            legacy: () => Effect.void,
          }),
          topicHandler({
            definition: Log,
            order: 1,
            position: () => Effect.undefined,
            apply: ({ body }) => Effect.sync(() => void applied.push(`log:${body.entries.length}`)),
            gone: () => Effect.void,
            legacy: () => Effect.void,
          }),
        ],
      });
      yield* w.engine.follow(listItem);
      yield* w.engine.follow(logItem);
      const read = yield* w.take;
      yield* w.answer(read, {
        receive: [
          { ...listItem, pos: "pa", body: { v: 1 } },
          { ...logItem, pos: { after: 1, changedAfter: 0 }, body: { entries: [1] } },
        ],
      });
      yield* w.engine.setAccount("acct-b");
      yield* w.engine.follow(listItem);
      yield* w.engine.follow(logItem);
      yield* Deferred.succeed(gate, undefined);
      const forB = yield* w.take;
      expect(forB.request.account).toBe("acct-b");
      expect(applied).toEqual(["list:1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a transport that dies leaves the operation to go out again", () =>
    Effect.gen(function* () {
      let calls = 0;
      const w = yield* world();
      const dying = yield* world({
        transport: () =>
          Effect.suspend(() => {
            calls += 1;
            return calls === 1
              ? Effect.die(new Error("decode failed"))
              : Effect.succeed({ ...empty, results: [] });
          }),
      });
      void w;
      const sending = yield* dying.engine
        .send({ type: SetValue.type, key: "k", body: { v: 1 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* dying.engine.idle;
      expect(calls).toBe(1);
      yield* TestClock.adjust("1 second");
      yield* dying.engine.idle;
      expect(calls).toBe(2);
      yield* Fiber.interrupt(sending);
    }).pipe(Effect.scoped),
  );

  it.effect("a push that comes while buffered pushes apply waits behind them", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(logItem);
      const read = yield* w.take;
      const gate = yield* Deferred.make<void>();
      yield* w.engine.push(
        logItem,
        Effect.gen(function* () {
          yield* Deferred.await(gate);
          w.log.push(10);
        }),
      );
      yield* w.answer(read, {});
      // The buffered push is now applying and waits; a new one must not pass it.
      const second = yield* w.engine
        .push(
          logItem,
          Effect.sync(() => void w.log.push(11)),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.join(second);
      expect(w.log).toEqual([]);
      yield* Deferred.succeed(gate, undefined);
      yield* w.engine.idle;
      expect(w.log).toEqual([10, 11]);
    }).pipe(Effect.scoped),
  );

  it.effect("mergeWhenChanged applies an overtaken read and asks again", () =>
    Effect.gen(function* () {
      const applied: Array<number> = [];
      const w = yield* world({
        topics: [
          topicHandler({
            definition: List,
            mergeWhenChanged: true,
            apply: ({ body }) => Effect.sync(() => void applied.push(body.v)),
            gone: () => Effect.void,
            legacy: () => Effect.void,
          }),
        ],
      });
      yield* w.engine.follow(listItem);
      const read = yield* w.take;
      yield* w.engine.push(listItem, Effect.void);
      yield* w.answer(read, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      const again = yield* w.take;
      expect(applied).toEqual([1]);
      expect(again.request.have).toEqual([listItem]);
    }).pipe(Effect.scoped),
  );

  it.effect("applies topics in their order and clears what an apply touched elsewhere", () =>
    Effect.gen(function* () {
      const applied: Array<string> = [];
      const Other = defineRelayClientTopic({
        topic: "test.other",
        kind: "whole",
        body: Schema.Struct({ v: Schema.Number }),
      });
      const otherItem = { topic: Other.topic, key: "" };
      const w = yield* world({
        topics: [
          topicHandler({
            definition: List,
            order: 2,
            apply: () =>
              Effect.sync(() => {
                applied.push("list");
                return [otherItem];
              }),
            gone: () => Effect.void,
            legacy: () => Effect.void,
          }),
          topicHandler({
            definition: Other,
            order: 1,
            apply: () => Effect.sync(() => void applied.push("other")),
            gone: () => Effect.void,
            legacy: () => Effect.void,
          }),
        ],
      });
      yield* w.engine.follow(listItem);
      yield* w.engine.follow(otherItem);
      const read = yield* w.take;
      yield* w.answer(read, {
        receive: [
          { ...listItem, pos: "pl", body: { v: 1 } },
          { ...otherItem, pos: "po", body: { v: 1 } },
        ],
      });
      yield* w.engine.idle;
      expect(applied).toEqual(["other", "list"]);
      yield* w.engine.wake("foreground");
      const next = yield* w.take;
      expect(next.request.have).toEqual([{ ...listItem, pos: "pl" }, otherItem]);
    }).pipe(Effect.scoped),
  );

  it.effect("replaceUnsent drops a queued operation a newer one of its key replaces", () =>
    Effect.gen(function* () {
      const w = yield* world({
        operations: [
          operationHandler({
            definition: SetValue,
            replaceUnsent: true,
            legacy: () => Effect.succeed({ _tag: "Accepted" }),
          }),
        ],
      });
      const busy = yield* w.engine
        .send({ type: SetValue.type, key: "a", body: { v: 1 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* w.take;
      const older = yield* w.engine
        .send({ type: SetValue.type, key: "b", body: { v: 2 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const newer = yield* w.engine
        .send({ type: SetValue.type, key: "b", body: { v: 3 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      expect(yield* Fiber.join(older)).toEqual({ _tag: "Replaced" });
      yield* w.answer(first, { results: [{ id: idOf(first) }] });
      yield* Fiber.join(busy);
      const next = yield* w.take;
      expect(next.request.send.map((message) => (message as { body: unknown }).body)).toEqual([
        { v: 3 },
      ]);
      yield* w.answer(next, { results: [{ id: idOf(next) }] });
      expect(yield* Fiber.join(newer)).toEqual({ _tag: "Accepted" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "an old push after a read, with later pushes lost, still converges on the next wake",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        yield* w.engine.follow(listItem);
        yield* w.answer(yield* w.take, { receive: [{ ...listItem, pos: "p2", body: { v: 2 } }] });
        yield* w.engine.idle;
        // The feature compares versions and drops it; the digest no longer says what is held.
        yield* w.engine.push(listItem, Effect.void);
        yield* w.engine.wake("foreground");
        const next = yield* w.take;
        expect(next.request.have).toEqual([listItem]);
        yield* w.answer(next, { receive: [{ ...listItem, pos: "p3", body: { v: 3 } }] });
        yield* w.engine.idle;
        expect(w.list.get("")).toBe(3);
      }).pipe(Effect.scoped),
  );

  it.effect("a closing send that meets the rate limit is sent again until it has a receipt", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 1 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* w.take;
      yield* w.answer(first, { retryAfter: 120 });
      yield* w.engine.idle;
      yield* TestClock.adjust("120 seconds");
      const closing = yield* w.take;
      expect((closing.request.send[0] as { readonly ttlSeconds: number }).ttlSeconds).toBe(0);
      yield* w.answer(closing, { retryAfter: 10 });
      yield* w.engine.idle;
      yield* TestClock.adjust("10 seconds");
      const again = yield* w.take;
      expect(idOf(again)).toBe(idOf(first));
      expect((again.request.send[0] as { readonly ttlSeconds: number }).ttlSeconds).toBe(0);
      yield* w.answer(again, { results: [{ id: idOf(again), refused: "expired" }] });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Refused", code: "expired" });
    }).pipe(Effect.scoped),
  );

  it.effect("a 409 did nothing, so a later 404 still sends the operation the old way", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 4 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* w.fail(yield* w.take, "account_mismatch");
      yield* w.engine.idle;
      yield* TestClock.adjust("1 second");
      yield* w.fail(yield* w.take, "not_found");
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
      expect(w.legacy).toEqual(["set:4"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a read that left before an unfollow and a new follow never overwrites the new one",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        yield* w.engine.follow(listItem);
        const old = yield* w.take;
        yield* w.engine.unfollow(listItem);
        yield* w.engine.follow(listItem);
        yield* w.engine.push(
          listItem,
          Effect.sync(() => void w.list.set("", 5)),
        );
        yield* w.answer(old, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
        const fresh = yield* w.take;
        expect(w.list.get("")).toBe(5);
        expect(fresh.request.have).toEqual([listItem]);
        yield* w.answer(fresh, { receive: [{ ...listItem, pos: "p5", body: { v: 5 } }] });
        yield* w.noRequest;
        expect(w.list.get("")).toBe(5);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a gone for a read that left before an unfollow and a new follow keeps the new one",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        yield* w.engine.follow(listItem);
        const old = yield* w.take;
        yield* w.engine.unfollow(listItem);
        yield* w.engine.follow(listItem);
        yield* w.answer(old, { receive: [{ ...listItem, gone: true }] });
        // The new follow is still read; had the gone removed it, no request would follow.
        const fresh = yield* w.take;
        expect(fresh.request.have).toEqual([listItem]);
        yield* w.answer(fresh, { receive: [{ ...listItem, pos: "p2", body: { v: 2 } }] });
        yield* w.engine.idle;
        expect(w.list.get("")).toBe(2);
        yield* w.engine.hint(listItem);
        const hinted = yield* w.take;
        expect(hinted.request.have).toEqual([{ ...listItem, pos: "p2" }]);
        yield* w.answer(hinted, {});
        yield* w.noRequest;
      }).pipe(Effect.scoped),
  );

  it.effect("an operation over the relay's body limit is refused before it is queued", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const huge = { v: 1, secret: "x".repeat(RELAY_MESSAGES_MAX_BODY_BYTES) };
      const exit = yield* Effect.exit(
        w.engine.submit({ type: SetValue.type, key: "k", body: huge }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      yield* w.noRequest;
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k2", body: { v: 2 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const next = yield* w.take;
      expect(next.request.send).toHaveLength(1);
      yield* w.answer(next, { results: [{ id: idOf(next) }] });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
    }).pipe(Effect.scoped),
  );

  it.effect("an operation's read-back asks for at most 500 items, then reads the rest", () =>
    Effect.gen(function* () {
      const Many = defineRelayMessageType({
        type: "test.many",
        latest: false,
        maxTtlSeconds: 60,
        body: Schema.Struct({}),
      });
      const keys = Array.from({ length: RELAY_CLIENT_SYNC_MAX_HAVE + 100 }, (_, i) => `k${i}`);
      const sends = yield* Queue.unbounded<Exchange>();
      let concluded = false;
      const readAfter = new Set<string>();
      const w = yield* world({
        transport: (request) =>
          request.send.length === 0
            ? Effect.sync(() => {
                if (concluded) for (const item of request.have) readAfter.add(item.key);
                return empty;
              })
            : Effect.gen(function* () {
                const reply = yield* Deferred.make<
                  RelayClientSyncResponse,
                  ClientSyncTransportFailure
                >();
                yield* Queue.offer(sends, { request, reply });
                return yield* Deferred.await(reply);
              }),
        operations: [
          operationHandler({
            definition: Many,
            affects: () => keys.map((key) => ({ topic: List.topic, key })),
            legacy: () => Effect.succeed({ _tag: "Accepted" }),
          }),
        ],
      });
      for (const key of keys) yield* w.engine.follow({ topic: List.topic, key });
      yield* w.engine.idle;
      const sending = yield* w.engine
        .send({ type: Many.type, key: "m", body: {} })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const send = yield* Queue.take(sends);
      expect(send.request.have).toHaveLength(RELAY_CLIENT_SYNC_MAX_HAVE);
      // Reads that leave before the operation runs say nothing about what it changed.
      concluded = true;
      yield* w.answer(send, { results: [{ id: idOf(send) }] });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
      yield* w.engine.idle;
      expect([...readAfter].sort()).toEqual(keys.slice(RELAY_CLIENT_SYNC_MAX_HAVE).sort());
    }).pipe(Effect.scoped),
  );

  it.effect("an item followed again while an operation is out is read once it concludes", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      yield* w.answer(yield* w.take, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      yield* w.engine.idle;
      const sending = yield* w.engine
        .send({ type: SetValue.type, key: "k", body: { v: 3 } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const send = yield* w.take;
      yield* w.engine.unfollow(listItem);
      yield* w.engine.follow(listItem);
      // The new follow's read reaches the relay before the operation commits.
      const early = yield* w.take;
      yield* w.answer(early, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      yield* w.answer(send, {
        results: [{ id: idOf(send) }],
        receive: [{ ...listItem, pos: "p3", body: { v: 3 } }],
      });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
      const after = yield* w.take;
      expect(after.request.have).toEqual([listItem]);
      yield* w.answer(after, { receive: [{ ...listItem, pos: "p3", body: { v: 3 } }] });
      yield* w.noRequest;
      expect(w.list.get("")).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "an item followed again while its topic turns out unsupported is read the old way",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        yield* w.engine.follow(listItem);
        const old = yield* w.take;
        yield* w.engine.unfollow(listItem);
        yield* w.engine.follow(listItem);
        yield* w.answer(old, { unsupported: [List.topic] });
        yield* w.noRequest;
        expect(w.legacy).toEqual([`read:${List.topic}:`]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a read is not applied over a push that came while an earlier topic's apply waited",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const Other = defineRelayClientTopic({
          topic: "test.other",
          kind: "whole",
          body: Schema.Struct({ v: Schema.Number }),
        });
        const otherItem = { topic: Other.topic, key: "" };
        const w = yield* world({
          topics: [
            topicHandler({
              definition: Other,
              apply: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(gate);
                }),
              gone: () => Effect.void,
              legacy: () => Effect.void,
            }),
            topicHandler({
              definition: List,
              order: 1,
              apply: ({ key, body }) => Effect.sync(() => void w.list.set(key, body.v)),
              gone: () => Effect.void,
              legacy: () => Effect.void,
            }),
          ],
        });
        yield* w.engine.follow(otherItem);
        yield* w.engine.follow(listItem);
        const read = yield* w.take;
        yield* w.answer(read, {
          receive: [
            { ...otherItem, pos: "po", body: { v: 1 } },
            { ...listItem, pos: "p1", body: { v: 1 } },
          ],
        });
        yield* Deferred.await(started);
        // Judged unchanged, then a newer list came by push before its turn to apply.
        yield* w.engine.push(
          listItem,
          Effect.sync(() => void w.list.set("", 2)),
        );
        yield* Deferred.succeed(gate, undefined);
        const again = yield* w.take;
        expect(w.list.get("")).toBe(2);
        expect(again.request.have).toEqual([listItem]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "an older read waiting to apply never overwrites the other line's newer read-back",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const Other = defineRelayClientTopic({
          topic: "test.other",
          kind: "whole",
          body: Schema.Struct({ v: Schema.Number }),
        });
        const otherItem = { topic: Other.topic, key: "" };
        const w = yield* world({
          topics: [
            topicHandler({
              definition: Other,
              apply: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(gate);
                }),
              gone: () => Effect.void,
              legacy: () => Effect.void,
            }),
            topicHandler({
              definition: List,
              order: 1,
              apply: ({ key, body }) => Effect.sync(() => void w.list.set(key, body.v)),
              gone: () => Effect.void,
              legacy: () => Effect.void,
            }),
          ],
        });
        yield* w.engine.follow(otherItem);
        yield* w.engine.follow(listItem);
        const read = yield* w.take;
        yield* w.answer(read, {
          receive: [
            { ...otherItem, pos: "po", body: { v: 1 } },
            { ...listItem, pos: "p2", body: { v: 2 } },
          ],
        });
        yield* Deferred.await(started);
        // The read is judged and waits; an operation on the other line runs and reads back.
        const sending = yield* w.engine
          .send({ type: SetValue.type, key: "k", body: { v: 3 } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const send = yield* w.take;
        yield* w.answer(send, {
          results: [{ id: idOf(send) }],
          receive: [{ ...listItem, pos: "p3", body: { v: 3 } }],
        });
        expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
        expect(w.list.get("")).toBe(3);
        yield* Deferred.succeed(gate, undefined);
        const again = yield* w.take;
        expect(w.list.get("")).toBe(3);
        expect(again.request.have).toEqual([listItem]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "an older read never applies after the other line concluded an operation it waits to read back",
    () =>
      Effect.gen(function* () {
        const readWaits = yield* Deferred.make<void>();
        const releaseRead = yield* Deferred.make<void>();
        const sendWaits = yield* Deferred.make<void>();
        const releaseSend = yield* Deferred.make<void>();
        const readApplied = yield* Deferred.make<void>();
        const whole = (topic: string) =>
          defineRelayClientTopic({
            topic,
            kind: "whole",
            body: Schema.Struct({ v: Schema.Number }),
          });
        const Other = whole("test.other");
        const Third = whole("test.third");
        const Last = whole("test.last");
        const otherItem = { topic: Other.topic, key: "" };
        const thirdItem = { topic: Third.topic, key: "" };
        const lastItem = { topic: Last.topic, key: "" };
        const w = yield* world({
          topics: [
            topicHandler({
              definition: Other,
              apply: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(readWaits, undefined);
                  yield* Deferred.await(releaseRead);
                }),
              gone: () => Effect.void,
              legacy: () => Effect.void,
            }),
            topicHandler({
              definition: Third,
              apply: ({ body }) =>
                body.v === 3
                  ? Effect.gen(function* () {
                      yield* Deferred.succeed(sendWaits, undefined);
                      yield* Deferred.await(releaseSend);
                    })
                  : Effect.void,
              gone: () => Effect.void,
              legacy: () => Effect.void,
            }),
            topicHandler({
              definition: List,
              order: 1,
              apply: ({ key, body }) => Effect.sync(() => void w.list.set(key, body.v)),
              gone: () => Effect.void,
              legacy: () => Effect.void,
            }),
            // Applied last on the read line: by then it has decided about the list.
            topicHandler({
              definition: Last,
              order: 2,
              apply: () => Deferred.succeed(readApplied, undefined).pipe(Effect.asVoid),
              gone: () => Effect.void,
              legacy: () => Effect.void,
            }),
          ],
          operations: [
            operationHandler({
              definition: SetValue,
              affects: () => [thirdItem, listItem],
              legacy: () => Effect.succeed({ _tag: "Accepted" }),
            }),
          ],
        });
        for (const item of [otherItem, thirdItem, listItem, lastItem]) {
          yield* w.engine.follow(item);
        }
        const read = yield* w.take;
        yield* w.answer(read, {
          receive: [
            { ...otherItem, pos: "po", body: { v: 1 } },
            { ...thirdItem, pos: "t0", body: { v: 0 } },
            { ...listItem, pos: "p2", body: { v: 2 } },
            { ...lastItem, pos: "l1", body: { v: 1 } },
          ],
        });
        // The read line judged the list at 2 and waits on an earlier topic's apply.
        yield* Deferred.await(readWaits);
        const sending = yield* w.engine
          .send({ type: SetValue.type, key: "k", body: { v: 3 } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const send = yield* w.take;
        yield* w.answer(send, {
          results: [{ id: idOf(send) }],
          receive: [
            { ...thirdItem, pos: "t3", body: { v: 3 } },
            { ...listItem, pos: "p3", body: { v: 3 } },
          ],
        });
        // The operation concluded; its read-back waits on a lower-order topic's apply.
        yield* Deferred.await(sendWaits);
        yield* Deferred.succeed(releaseRead, undefined);
        yield* Deferred.await(readApplied);
        expect(w.list.get("")).toBeUndefined();
        yield* Deferred.succeed(releaseSend, undefined);
        expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
        expect(w.list.get("")).toBe(3);
      }).pipe(Effect.scoped),
  );
});

describe("an operation's one-off read-back", () => {
  const SetAnswered = defineRelayMessageType({
    type: "test.set-answered",
    latest: false,
    maxTtlSeconds: 60,
    body: Schema.Struct({ v: Schema.Number }),
  });
  const withReadBack = Effect.gen(function* () {
    const w = yield* world();
    w.engine.registerOperations([
      operationHandler({
        definition: SetAnswered,
        affects: () => [listItem],
        readBack: () => [listItem],
        legacy: () => Effect.succeed({ _tag: "Accepted" }),
      }),
    ]);
    return w;
  });
  const sendSet = (w: Effect.Success<typeof withReadBack>) =>
    w.engine
      .send({ type: SetAnswered.type, key: "k", body: { v: 3 } })
      .pipe(Effect.forkChild({ startImmediately: true }));

  it.effect("reads an item nobody follows in the operation's request, and answers with it", () =>
    Effect.gen(function* () {
      const w = yield* withReadBack;
      const sending = yield* sendSet(w);
      const send = yield* w.take;
      expect(send.request.have).toEqual([listItem]);
      yield* w.answer(send, {
        results: [{ id: idOf(send) }],
        receive: [{ ...listItem, pos: "p3", body: { v: 3 } }],
      });
      expect(yield* Fiber.join(sending)).toEqual({
        _tag: "Accepted",
        readBack: [{ ref: listItem, body: { v: 3 } }],
      });
      expect(w.list.get("")).toBe(3);
      yield* w.engine.wake("foreground");
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );

  it.effect("written while its request is out, it is not the operation's answer", () =>
    Effect.gen(function* () {
      const w = yield* withReadBack;
      const sending = yield* sendSet(w);
      const send = yield* w.take;
      // A push (older or newer, nobody knows) lands before the response.
      yield* w.engine.push(
        listItem,
        Effect.sync(() => void w.list.set("", 2)),
      );
      yield* w.answer(send, {
        results: [{ id: idOf(send) }],
        receive: [{ ...listItem, pos: "p3", body: { v: 3 } }],
      });
      expect(yield* Fiber.join(sending)).toEqual({ _tag: "Accepted" });
      expect(w.list.get("")).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("unfollowed while its read-back is out, the operation still gets it", () =>
    Effect.gen(function* () {
      const w = yield* withReadBack;
      yield* w.engine.follow(listItem);
      yield* w.answer(yield* w.take, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      const sending = yield* sendSet(w);
      const send = yield* w.take;
      yield* w.engine.unfollow(listItem);
      yield* w.answer(send, {
        results: [{ id: idOf(send) }],
        receive: [{ ...listItem, pos: "p3", body: { v: 3 } }],
      });
      expect(yield* Fiber.join(sending)).toEqual({
        _tag: "Accepted",
        readBack: [{ ref: listItem, body: { v: 3 } }],
      });
      // Not followed after it.
      yield* w.engine.wake("foreground");
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );

  it.effect(
    "followed while that request is out, it is read as a new follow, even if it fails",
    () =>
      Effect.gen(function* () {
        const w = yield* withReadBack;
        const sending = yield* sendSet(w);
        const send = yield* w.take;
        yield* w.engine.follow(listItem);
        const own = yield* w.take;
        expect(own.request.have).toEqual([listItem]);
        yield* w.fail(send, "failed");
        yield* w.answer(own, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
        expect(w.list.get("")).toBe(1);
        yield* TestClock.adjust("2 seconds");
        const again = yield* w.take;
        expect(again.request.have).toEqual([listItem]);
        yield* w.answer(again, {
          results: [{ id: idOf(again) }],
          receive: [{ ...listItem, pos: "p3", body: { v: 3 } }],
        });
        expect(yield* Fiber.join(sending)).toEqual({
          _tag: "Accepted",
          readBack: [{ ref: listItem, body: { v: 3 } }],
        });
        yield* w.engine.wake("foreground");
        const woken = yield* w.take;
        expect(woken.request.have).toEqual([{ ...listItem, pos: "p3" }]);
        yield* w.answer(woken, {});
        yield* w.noRequest;
      }).pipe(Effect.scoped),
  );
});

describe("why a request went out", () => {
  it.effect("names what asked for it, each once, merged while a request was out", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      const first = yield* w.take;
      expect(first.request.reason).toEqual(["follow"]);
      yield* w.engine.hint(listItem);
      yield* w.engine.wake("foreground");
      yield* w.engine.hint(listItem);
      yield* w.answer(first, {});
      const second = yield* w.take;
      expect(second.request.reason).toEqual(["hint", "foreground"]);
      yield* w.answer(second, {});
      yield* w.engine.pushConnected;
      const third = yield* w.take;
      expect(third.request.reason).toEqual(["push-connected"]);
      yield* w.answer(third, { pending: [listItem] });
      // Nothing new asked: the relay left work.
      const fourth = yield* w.take;
      expect(fourth.request.reason).toEqual(["more"]);
      yield* w.answer(fourth, {});
      yield* w.noRequest;
    }).pipe(Effect.scoped),
  );

  it.effect("says retry once a request failed, on either line", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(logItem);
      yield* w.fail(yield* w.take, "failed");
      yield* w.engine.idle;
      yield* TestClock.adjust("1 second");
      const read = yield* w.take;
      expect(read.request.reason).toEqual(["retry"]);
      yield* w.answer(read, {});
      yield* w.noRequest;

      const outcome = yield* w.engine.submit({
        type: Chat.type,
        key: "c1",
        body: { clientMessageId: "m1" },
      });
      const send = yield* w.take;
      expect(send.request.reason).toEqual(["send"]);
      yield* w.fail(send, "failed");
      yield* w.engine.idle;
      yield* TestClock.adjust("1 second");
      const again = yield* w.take;
      expect(again.request.reason).toEqual(["retry"]);
      yield* w.answer(again, { results: [{ id: idOf(again) }] });
      expect(yield* outcome).toEqual({ _tag: "Accepted" });
    }).pipe(Effect.scoped),
  );

  it("is sent by dev builds only", () => {
    const request = { account: "acct-a", send: [], have: [] };
    expect(withRelaySyncReason("dev", request, ["hint", "hint", "send"])).toEqual({
      ...request,
      reason: ["hint", "send"],
    });
    for (const environment of ["staging", "prod"]) {
      expect(withRelaySyncReason(environment, request, ["hint"])).toEqual(request);
    }
  });
});

/**
 * Lets every fiber go on for a while, then says whether this one has ended. A wait that ends
 * too early has no milestone to await.
 */
const endedMeanwhile = (fiber: Fiber.Fiber<void>) =>
  Effect.gen(function* () {
    for (let step = 0; step < 100; step += 1) yield* Effect.yieldNow;
    return fiber.pollUnsafe() !== undefined;
  });

describe("awaitRead", () => {
  it.effect("waits while the read line asks the feature for its position", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const w = yield* world({
        topics: [
          topicHandler({
            definition: Log,
            position: () => Deferred.await(gate).pipe(Effect.as({ after: 0, changedAfter: 0 })),
            apply: () => Effect.void,
            gone: () => Effect.void,
            legacy: () => Effect.void,
          }),
        ],
      });
      yield* w.engine.follow(logItem);
      for (let step = 0; step < 100; step += 1) yield* Effect.yieldNow;
      const waiting = yield* Effect.forkChild(w.engine.awaitRead(logItem));
      expect(yield* endedMeanwhile(waiting)).toBe(false);
      yield* Deferred.succeed(gate, undefined);
      const read = yield* w.take;
      expect(yield* endedMeanwhile(waiting)).toBe(false);
      yield* w.answer(read, {});
      yield* Fiber.join(waiting);
    }).pipe(Effect.scoped),
  );

  it.effect("waits for a read again that a change during the read made due now", () =>
    Effect.gen(function* () {
      // Any time but 0: a read again due now must not look like a backoff.
      yield* TestClock.adjust("1 hour");
      const w = yield* world();
      yield* w.engine.follow(listItem);
      const first = yield* w.take;
      const waiting = yield* Effect.forkChild(w.engine.awaitRead(listItem));
      yield* w.engine.push(
        listItem,
        Effect.sync(() => void w.list.set("", 2)),
      );
      yield* w.answer(first, { receive: [{ ...listItem, pos: "p1", body: { v: 1 } }] });
      const again = yield* w.take;
      expect(yield* endedMeanwhile(waiting)).toBe(false);
      yield* w.answer(again, { receive: [{ ...listItem, pos: "p2", body: { v: 2 } }] });
      yield* Fiber.join(waiting);
      expect(w.list.get("")).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("waits for a full read a wake queued behind another item's read", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.engine.follow(listItem);
      yield* w.engine.follow(logItem);
      yield* w.answer(yield* w.take, {});
      yield* w.noRequest;
      yield* w.engine.hint(listItem);
      const listRead = yield* w.take;
      expect(listRead.request.have.map((item) => item.topic)).toEqual([List.topic]);
      yield* w.engine.wake("foreground");
      const waiting = yield* Effect.forkChild(w.engine.awaitRead(logItem));
      expect(yield* endedMeanwhile(waiting)).toBe(false);
      yield* w.answer(listRead, {});
      const full = yield* w.take;
      expect(full.request.have.map((item) => item.topic).toSorted()).toEqual(
        [List.topic, Log.topic].toSorted(),
      );
      yield* w.answer(full, {});
      yield* Fiber.join(waiting);
    }).pipe(Effect.scoped),
  );
});
