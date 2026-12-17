// fwai: cloud sync's turn barrier.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type FwaiSyncBindingRegistration,
  type FwaiSyncFlushRequest,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as FwaiSyncBarrier from "./FwaiSyncBarrier.ts";

const desktop = { sessionId: AuthSessionId.make("session-desktop") };
const other = { sessionId: AuthSessionId.make("session-other") };

const binding = (id: string, remotePath: string): FwaiSyncBindingRegistration => ({
  bindingId: id,
  remotePath,
  ignores: ["node_modules"],
});

/** Takes each request from `requests` into a queue the test answers from. */
const forward = (requests: Stream.Stream<FwaiSyncFlushRequest>) =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<FwaiSyncFlushRequest>();
    yield* requests.pipe(
      Stream.runForEach((request) => Queue.offer(received, request)),
      Effect.forkScoped,
    );
    return received;
  });

describe("FwaiSyncBarrier", () => {
  it("covers a folder, the folders inside it and the one holding it", () => {
    assert.isTrue(FwaiSyncBarrier.coversPath("/workspace/app", "/workspace/app"));
    assert.isTrue(FwaiSyncBarrier.coversPath("/workspace/app/", "/workspace/app/src"));
    assert.isTrue(FwaiSyncBarrier.coversPath("/workspace/app/src", "/workspace/app"));
    assert.isFalse(FwaiSyncBarrier.coversPath("/workspace/app", "/workspace/application"));
    assert.isFalse(FwaiSyncBarrier.coversPath("/workspace/app", "/workspace/other"));
  });

  it.effect("starts at once when no binding covers the folder", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      assert.deepStrictEqual(yield* barrier.flush({ path: "/workspace/app" }), []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("asks the desktop holding the binding and returns its answer", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      const requests = yield* barrier.connect(desktop, {
        bindings: [binding("binding0001", "/workspace/app")],
      });
      const received = yield* forward(requests);
      const flushing = yield* barrier.flush({ path: "/workspace/app/src" }).pipe(Effect.forkChild);
      const request = yield* Queue.take(received);
      assert.strictEqual(request.bindingId, "binding0001");
      const conflict = { root: "notes.md", localChanges: [], cloudChanges: [] };
      // Another session cannot answer for the desktop.
      yield* barrier.reportFlush(other, {
        requestId: request.requestId,
        flushed: false,
        conflicts: [],
        problems: [],
        error: "spoofed",
      });
      yield* barrier.reportFlush(desktop, {
        requestId: request.requestId,
        flushed: true,
        conflicts: [conflict],
        problems: [],
        error: null,
      });
      const [result] = yield* Fiber.join(flushing);
      assert.strictEqual(result?.outcome, "flushed");
      assert.deepStrictEqual(result?.conflicts, [conflict]);
      assert.isNull(result?.error);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("gives up on a desktop that does not answer in time", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      const requests = yield* barrier.connect(desktop, {
        bindings: [binding("binding0001", "/workspace/app")],
      });
      const received = yield* forward(requests);
      const flushing = yield* barrier
        .flush({ path: "/workspace/app", timeout: "3 seconds" })
        .pipe(Effect.forkChild);
      const request = yield* Queue.take(received);
      yield* TestClock.adjust("3 seconds");
      const [result] = yield* Fiber.join(flushing);
      assert.strictEqual(result?.outcome, "timeout");
      // A late answer is dropped.
      yield* barrier.reportFlush(desktop, {
        requestId: request.requestId,
        flushed: true,
        conflicts: [],
        problems: [],
        error: null,
      });
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("reports the desktop's own refusal and a session that was not connected", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      const requests = yield* barrier.connect(desktop, {
        bindings: [binding("binding0001", "/workspace/app"), binding("binding0002", "/workspace")],
      });
      const received = yield* forward(requests);
      const flushing = yield* barrier.flush({ path: "/workspace/app" }).pipe(Effect.forkChild);
      for (const _ of [0, 1]) {
        const request = yield* Queue.take(received);
        yield* barrier.reportFlush(desktop, {
          requestId: request.requestId,
          flushed: false,
          conflicts: [],
          problems: [],
          error: request.bindingId === "binding0002" ? "Cloud sync is not running." : null,
        });
      }
      const outcomes = (yield* Fiber.join(flushing))
        .map((result) => `${result.bindingId}:${result.outcome}`)
        .toSorted();
      assert.deepStrictEqual(outcomes, ["binding0001:not-connected", "binding0002:error"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("remembers a binding while its desktop is away and says when it was last seen", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      yield* TestClock.adjust("1 hour");
      yield* Effect.scoped(
        Effect.asVoid(
          barrier.connect(desktop, { bindings: [binding("binding0001", "/workspace/app")] }),
        ),
      );
      yield* TestClock.adjust("2 hours");
      // A new server process reads the bindings back.
      const restarted = yield* FwaiSyncBarrier.make;
      const [result] = yield* restarted.flush({ path: "/workspace/app" });
      assert.strictEqual(result?.outcome, "offline");
      assert.strictEqual(result?.lastSeenAt, "1970-01-01T01:00:00.000Z");
      // Web and mobile read the same through the binding list.
      assert.deepStrictEqual(yield* restarted.list, [
        {
          bindingId: "binding0001",
          remotePath: "/workspace/app",
          online: false,
          lastSeenAt: "1970-01-01T01:00:00.000Z",
          lastFlush: { outcome: "offline", at: "1970-01-01T03:00:00.000Z", conflicts: 0 },
        },
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("answers a flush pending when the desktop disconnects as offline", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      const connected = yield* Deferred.make<void>();
      const disconnect = yield* Deferred.make<void>();
      const desktopFiber = yield* Effect.gen(function* () {
        const requests = yield* barrier.connect(desktop, {
          bindings: [binding("binding0001", "/workspace/app")],
        });
        const received = yield* forward(requests);
        yield* Deferred.succeed(connected, undefined);
        yield* Queue.take(received);
        yield* Deferred.await(disconnect);
      }).pipe(Effect.scoped, Effect.forkChild);
      yield* Deferred.await(connected);
      const flushing = yield* barrier.flush({ path: "/workspace/app" }).pipe(Effect.forkChild);
      yield* Deferred.succeed(disconnect, undefined);
      yield* Fiber.join(desktopFiber);
      const [result] = yield* Fiber.join(flushing);
      assert.strictEqual(result?.outcome, "offline");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("replaces only what the same session registered before", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      yield* Effect.scoped(
        Effect.asVoid(
          barrier.connect(desktop, {
            bindings: [
              binding("binding0001", "/workspace/a"),
              binding("binding0002", "/workspace/b"),
            ],
          }),
        ),
      );
      yield* Effect.scoped(
        Effect.asVoid(
          barrier.connect(other, { bindings: [binding("binding0003", "/workspace/c")] }),
        ),
      );
      yield* Effect.scoped(
        Effect.asVoid(
          barrier.connect(desktop, { bindings: [binding("binding0002", "/workspace/b")] }),
        ),
      );
      const restarted = yield* FwaiSyncBarrier.make;
      const ids = (yield* restarted.bindingsFor("/workspace"))
        .map((entry) => entry.registration.bindingId)
        .toSorted();
      assert.deepStrictEqual(ids, ["binding0002", "binding0003"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
