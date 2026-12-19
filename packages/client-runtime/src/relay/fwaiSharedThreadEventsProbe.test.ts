import { RelaySharedThreadEventsPing, RelaySharedThreadEventsPong } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import { TestClock } from "effect/testing";

import * as SharedThreadEvents from "./sharedThreadEvents.ts";

// Coming back pings the push channel at once; one that does not answer soon is replaced
// without waiting for the minute-long heartbeat or a reconnect delay.

class FakeWebSocket extends EventTarget {
  readyState = 1;
  readonly sent: Array<unknown> = [];
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  answer(text: string) {
    this.dispatchEvent(new MessageEvent("message", { data: text }));
  }
}

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

const connectOnce = Effect.gen(function* () {
  const sockets: Array<FakeWebSocket> = [];
  const layer = SharedThreadEvents.layerWebSocket.pipe(
    Layer.provide(
      Layer.succeed(Socket.WebSocketConstructor, () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws as unknown as globalThis.WebSocket;
      }),
    ),
  );
  const probes = yield* Queue.sliding<void>(1);
  const socket = yield* SharedThreadEvents.SharedThreadEventsSocket.pipe(Effect.provide(layer));
  const opened = yield* Deferred.make<void>();
  const fiber = yield* socket
    .connect("wss://relay.test/events", {
      onOpen: Deferred.succeed(opened, undefined).pipe(Effect.asVoid),
      onHint: () => Effect.void,
      probes,
    })
    .pipe(Effect.forkScoped);
  yield* Deferred.await(opened);
  return { ws: sockets[0]!, probes, fiber };
});

describe("the share push channel's wake probe", () => {
  it.effect("ends a connection that does not answer the probe in time", () =>
    Effect.gen(function* () {
      const { ws, probes, fiber } = yield* connectOnce;
      yield* Queue.offer(probes, undefined);
      yield* settle;
      expect(ws.sent).toEqual([RelaySharedThreadEventsPing]);
      yield* TestClock.adjust(SharedThreadEvents.PROBE_TIMEOUT);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Option.getOrUndefined(Exit.findErrorOption(exit))).toEqual(
        new SharedThreadEvents.SharedThreadEventsSocketError({ reason: "probe" }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a connection that answers, with a pong or any other frame", () =>
    Effect.gen(function* () {
      const { ws, probes, fiber } = yield* connectOnce;
      yield* Queue.offer(probes, undefined);
      yield* settle;
      ws.answer(RelaySharedThreadEventsPong);
      yield* settle;
      yield* TestClock.adjust(SharedThreadEvents.PROBE_TIMEOUT);
      expect(fiber.pollUnsafe()).toBeUndefined();

      // Any frame is a sign of life, not only the pong a hint handled in line may hold up.
      yield* Queue.offer(probes, undefined);
      yield* settle;
      ws.answer("{}");
      yield* settle;
      yield* TestClock.adjust(SharedThreadEvents.PROBE_TIMEOUT);
      expect(fiber.pollUnsafe()).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("reconnects at once after a failed probe, without the retry delay", () =>
    Effect.gen(function* () {
      const kicks = yield* Queue.sliding<void>(1);
      const probes = yield* Queue.sliding<void>(1);
      const connects = yield* Queue.unbounded<void>();
      const socket = SharedThreadEvents.SharedThreadEventsSocket.of({
        connect: (_url, handlers) =>
          Effect.gen(function* () {
            yield* Queue.offer(connects, undefined);
            yield* handlers.onOpen;
            yield* Queue.take(handlers.probes!);
            return yield* new SharedThreadEvents.SharedThreadEventsSocketError({
              reason: "probe",
            });
          }),
      });
      yield* SharedThreadEvents.runSharedThreadEvents({
        authorize: Effect.succeedSome("wss://relay.test/events"),
        refresh: Effect.void,
        onHint: () => Effect.void,
        kicks,
        probes,
      }).pipe(
        Effect.provideService(SharedThreadEvents.SharedThreadEventsSocket, socket),
        Effect.forkScoped,
      );
      yield* Queue.take(connects);
      yield* Queue.offer(probes, undefined);
      yield* Queue.take(connects);
    }).pipe(Effect.scoped),
  );
});
