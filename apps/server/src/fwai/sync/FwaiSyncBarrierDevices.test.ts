// fwai: cloud sync bindings a local fwai server registers are kept per computer.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type FwaiSyncBindingRegistration,
  type FwaiSyncFlushRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Exit from "effect/Exit";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as FwaiSyncBarrier from "./FwaiSyncBarrier.ts";

const MAC = "0b5f1f0e-9a51-4d6c-8e57-1f3c2a9d7b10";
const LAPTOP = "7c2d9e41-3b6a-4f08-9d1e-5a4b3c2d1e0f";

const binding = (id: string, remotePath: string): FwaiSyncBindingRegistration => ({
  bindingId: id,
  remotePath,
  ignores: [],
});

const forward = (requests: Stream.Stream<FwaiSyncFlushRequest>) =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<FwaiSyncFlushRequest>();
    yield* requests.pipe(
      Stream.runForEach((request) => Queue.offer(received, request)),
      Effect.forkScoped,
    );
    return received;
  });

describe("FwaiSyncBarrier per computer", () => {
  it.effect("replaces a computer's bindings when it comes back under a new session", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      const first = yield* Scope.make();
      yield* barrier
        .connect(
          { sessionId: AuthSessionId.make("session-1") },
          {
            deviceId: MAC,
            bindings: [
              binding("binding0001", "/workspace/a"),
              binding("binding0002", "/workspace/b"),
            ],
          },
        )
        .pipe(Effect.asVoid, Scope.provide(first));
      yield* Scope.close(first, Exit.void);
      // A desktop window's registration is kept by its own session, untouched by the computer's.
      yield* barrier
        .connect(
          { sessionId: AuthSessionId.make("session-window") },
          { bindings: [binding("binding0003", "/workspace/c")] },
        )
        .pipe(Effect.asVoid, Effect.scoped);

      yield* barrier
        .connect(
          { sessionId: AuthSessionId.make("session-2") },
          { deviceId: MAC, bindings: [binding("binding0001", "/workspace/a")] },
        )
        .pipe(Effect.asVoid, Effect.scoped);

      const listed = yield* barrier.list;
      assert.deepStrictEqual(
        listed.map((entry) => [entry.bindingId, entry.deviceId ?? null]).toSorted(),
        [
          ["binding0001", MAC],
          ["binding0003", null],
        ],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("keeps the computer across a restart of the environment", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      yield* barrier
        .connect(
          { sessionId: AuthSessionId.make("session-1") },
          { deviceId: MAC, bindings: [binding("binding0001", "/workspace/a")] },
        )
        .pipe(Effect.asVoid, Effect.scoped);
      const restarted = yield* FwaiSyncBarrier.make;
      const [found] = yield* restarted.bindingsFor("/workspace/a", MAC);
      assert.strictEqual(found?.deviceId, MAC);
      assert.deepStrictEqual(yield* restarted.bindingsFor("/workspace/a", LAPTOP), []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("flushes only the computer asked for", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      const mac = yield* forward(
        yield* barrier.connect(
          { sessionId: AuthSessionId.make("session-mac") },
          { deviceId: MAC, bindings: [binding("binding0001", "/workspace/app")] },
        ),
      );
      const laptop = yield* forward(
        yield* barrier.connect(
          { sessionId: AuthSessionId.make("session-laptop") },
          { deviceId: LAPTOP, bindings: [binding("binding0002", "/workspace/app")] },
        ),
      );
      const flushing = yield* barrier
        .flush({ path: "/workspace/app", deviceId: LAPTOP })
        .pipe(Effect.forkChild);
      const request = yield* Queue.take(laptop);
      assert.strictEqual(request.bindingId, "binding0002");
      yield* barrier.reportFlush(
        { sessionId: AuthSessionId.make("session-laptop") },
        { requestId: request.requestId, flushed: true, conflicts: [], problems: [], error: null },
      );
      const results = yield* Fiber.join(flushing);
      assert.deepStrictEqual(
        results.map((result) => [result.bindingId, result.outcome]),
        [["binding0002", "flushed"]],
      );
      assert.strictEqual(yield* Queue.size(mac), 0);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );
});

describe("FwaiSyncBarrier for local commands", () => {
  it.effect("passes the desktop's hold through and keeps its events for the next turn", () =>
    Effect.gen(function* () {
      const barrier = yield* FwaiSyncBarrier.make;
      const session = { sessionId: AuthSessionId.make("session-mac") };
      const mac = yield* forward(
        yield* barrier.connect(session, {
          deviceId: MAC,
          bindings: [binding("binding0001", "/workspace/app")],
        }),
      );
      const event = {
        id: "event-1",
        bindingId: "binding0001",
        at: "2026-12-14T00:00:00.000Z",
        type: "conflict-resolved" as const,
        path: "a.ts",
        savedAs: "a.conflict.ts",
        device: "mac",
      };
      const command = yield* barrier
        .flush({ path: "/workspace/app/src", deviceId: MAC, deferEvents: true })
        .pipe(Effect.forkChild);
      const first = yield* Queue.take(mac);
      yield* barrier.reportFlush(session, {
        requestId: first.requestId,
        flushed: false,
        conflicts: [],
        problems: [],
        error: null,
        events: [event],
        hold: { reason: "git-local", repo: "" },
        paused: false,
      });
      const [held] = yield* Fiber.join(command);
      assert.strictEqual(held?.outcome, "not-connected");
      assert.deepStrictEqual(held?.hold, { reason: "git-local", repo: "" });

      const turn = yield* barrier.flush({ path: "/workspace/app" }).pipe(Effect.forkChild);
      const second = yield* Queue.take(mac);
      yield* barrier.reportFlush(session, {
        requestId: second.requestId,
        flushed: true,
        conflicts: [],
        problems: [],
        error: null,
      });
      const [flushed] = yield* Fiber.join(turn);
      assert.deepStrictEqual(flushed?.events, [event]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );
});
