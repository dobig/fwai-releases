import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceFixtures.ts";

const { layerAll: layerPersistence } = makePersistenceLayers();

// fwai: a settlement write that hits a full disk is retried like a locked one, so the
// claimed row does not stay running and block its thread until restart.
it.effect("keeps requeueing a failed claim while the disk is full", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-disk-full";
    const workerId = "worker-requeue-disk-full";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-disk-full"),
        threadId: ThreadId.make("thread:worker-requeue-disk-full"),
        request: {
          type: "provider-runtime.continue",
          sourceRunId: RunId.make("run:worker-requeue-disk-full"),
        },
      },
    ]);

    const fullWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstFullWrite = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(fullWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstFullWrite, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({
                  reason: SqlError.classifySqliteError({ errcode: 13, errno: 13 }),
                }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated disk is full",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstFullWrite);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);
