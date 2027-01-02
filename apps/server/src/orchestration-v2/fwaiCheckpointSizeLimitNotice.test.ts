import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CHECKPOINT_TOO_LARGE_NOTICE,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
  makeRootTurnNode,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

const layerProjectionStoreTest = (() => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "fwai-checkpoint-size-notice" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  );
  return Layer.mergeAll(
    databaseLayer,
    runtimeLayer,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    ThreadManagement.layer.pipe(
      Layer.provide(
        Layer.mergeAll(runtimeLayer, CommandReceiptStore.layer, ServerSettings.layerTest({})),
      ),
      Layer.provide(databaseLayer),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)));
})();

it.layer(layerProjectionStoreTest)("CheckpointCaptureServiceV2 size limit", (it) => {
  it.effect.each([{ hit: true }, { hit: false }])(
    "says in the thread when a checkpoint was skipped for size, hit=$hit",
    ({ hit }) =>
      Effect.gen(function* () {
        const key = `fwai-size-${hit}`;
        const threadId = ThreadId.make(`thread:${key}`);
        const runId = RunId.make(`run:${key}`);
        const scopeId = CheckpointScopeId.make(`scope:${key}`);
        const rootNodeId = NodeId.make(`node:${key}`);
        const providerThreadId = ProviderThreadId.make(`provider-thread:${key}`);
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;

        const run = makeRun(threadId, runId, now, {
          ordinal: 1,
          providerThreadId,
          rootNodeId,
          status: "completed",
          completedAt: now,
        });
        const baseline = makeCheckpoint(threadId, scopeId, 0, now, {
          id: CheckpointId.make(`checkpoint:${key}:0`),
          nodeId: rootNodeId,
          ref: CheckpointRef.make(`checkpoint-ref:${key}:0`),
        });
        const captured = makeCheckpoint(threadId, scopeId, 1, now, {
          id: CheckpointId.make(`checkpoint:${key}:1`),
          runId,
          nodeId: rootNodeId,
          parentCheckpointId: baseline.id,
          appRunOrdinal: 1,
          status: "error",
          ref: CheckpointRef.make(`checkpoint-ref:${key}:1`),
        });
        const node = makeRootTurnNode(threadId, runId, rootNodeId, scopeId, providerThreadId, now, {
          status: "completed",
        });
        const scope = makeCheckpointScope(threadId, scopeId, now, {
          runId,
          nodeId: rootNodeId,
          providerThreadId,
        });
        const seed: Array<OrchestrationV2DomainEvent> = [
          threadCreatedEvent(
            `event:${key}:thread`,
            makeThread(threadId, now, { projectId: ProjectId.make(`project:${key}`) }),
          ),
          runEvent(`event:${key}:run`, "run.updated", run, now),
          nodeUpdatedEvent(`event:${key}:node`, node, now),
          providerThreadUpdatedEvent(
            `event:${key}:provider-thread`,
            makeProviderThread(threadId, providerThreadId, now, {
              ownerNodeId: rootNodeId,
              lastRunOrdinal: run.ordinal,
            }),
          ),
          checkpointScopeCreatedEvent(`event:${key}:scope`, scope, now),
          checkpointCapturedEvent(`event:${key}:baseline`, baseline, now),
        ];
        yield* Effect.forEach(seed, (event) => projectionStore.apply(event));

        const realEventSink = yield* EventSink.EventSinkV2;
        const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
        const checkpointServiceLayer = Layer.effect(
          CheckpointService.CheckpointServiceV2,
          Effect.map(CheckpointService.CheckpointServiceV2, (base) =>
            CheckpointService.CheckpointServiceV2.of({
              ...base,
              capture: () => Effect.succeed(captured),
              hitSizeLimit: (checkpoint) => Effect.succeed(hit && checkpoint.id === captured.id),
            }),
          ),
        ).pipe(
          Layer.provide(
            Layer.fresh(CheckpointService.layer).pipe(
              Layer.provide(
                Layer.mergeAll(
                  IdAllocator.layer,
                  Layer.merge(NodeServices.layer, workspaceFoldersTestLayer()),
                  checkpointStoreTestLayer(),
                ),
              ),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
        );
        const layerCapture = Layer.fresh(CheckpointCaptureService.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              checkpointServiceLayer,
              Layer.succeed(EventSink.EventSinkV2, {
                ...realEventSink,
                commitCommand: (input) =>
                  realEventSink
                    .commitCommand(input)
                    .pipe(Effect.tap(() => Ref.set(committed, input.events))),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
          yield* service.execute({ threadId, runId, scopeId });
          const notices = (yield* Ref.get(committed)).flatMap((event) =>
            event.type === "turn-item.updated" && event.payload.type === "system_notice"
              ? [{ level: event.payload.level, message: event.payload.message }]
              : [],
          );
          assert.deepEqual(
            notices,
            hit ? [{ level: "warning", message: CHECKPOINT_TOO_LARGE_NOTICE }] : [],
          );
        }).pipe(Effect.provide(layerCapture));
      }),
  );
});
