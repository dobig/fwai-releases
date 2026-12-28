import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";

import * as SharedThreadEvents from "./sharedThreadEvents.ts";

class FakeWebSocket extends EventTarget {
  readyState = 1;
  send() {}
  close() {
    this.readyState = 3;
  }
}

const closedWith = (code: number) =>
  Effect.gen(function* () {
    const sockets: Array<FakeWebSocket> = [];
    const socket = yield* SharedThreadEvents.SharedThreadEventsSocket.pipe(
      Effect.provide(
        SharedThreadEvents.layerWebSocket.pipe(
          Layer.provide(
            Layer.succeed(Socket.WebSocketConstructor, () => {
              const ws = new FakeWebSocket();
              sockets.push(ws);
              return ws as unknown as globalThis.WebSocket;
            }),
          ),
        ),
      ),
    );
    const opened = yield* Deferred.make<void>();
    const fiber = yield* socket
      .connect("wss://relay.test/events", {
        onOpen: Deferred.succeed(opened, undefined).pipe(Effect.asVoid),
        onHint: () => Effect.void,
      })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(opened);
    sockets[0]!.readyState = 3;
    sockets[0]!.dispatchEvent(Object.assign(new Event("close"), { code, reason: "" }));
    const exit = yield* Fiber.await(fiber);
    const error = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : Option.none();
    return Option.getOrUndefined(error)?.closeCode;
  }).pipe(Effect.scoped);

describe("the share push channel's first retry", () => {
  it("comes within 0.5–2 s when quick, and within 0–30 s otherwise", () => {
    const millis = (attempt: number, random: number, quick: boolean) =>
      Duration.toMillis(SharedThreadEvents.reconnectDelay(attempt, random, quick));
    expect([millis(0, 0, true), millis(0, 0.9999, true)]).toEqual([500, 1999]);
    expect([millis(0, 0, false), millis(0, 0.9999, false)]).toEqual([0, 29_997]);
    // Later retries back off as before, quick or not.
    expect(millis(1, 0, true)).toBe(30_000);
  });

  it.effect("knows the close code a relay restart sends", () =>
    Effect.gen(function* () {
      expect(yield* closedWith(1012)).toBe(1012);
      expect(yield* closedWith(1001)).toBe(1001);
      expect(yield* closedWith(1006)).toBe(1006);
    }),
  );
});
