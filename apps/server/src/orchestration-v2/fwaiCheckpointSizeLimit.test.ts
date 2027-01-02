import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
  VcsCheckpointSizeLimitError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  checkpointStoreTestLayer,
  makeCheckpointScope,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";
import * as CheckpointService from "./CheckpointService.ts";

const NOW = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");

const scopeFor = (
  name: string,
  cwd: string,
  overrides: Partial<OrchestrationV2CheckpointScope> = {},
): OrchestrationV2CheckpointScope =>
  makeCheckpointScope(
    ThreadId.make(`thread:${name}`),
    CheckpointScopeId.make(`checkpoint-scope:${name}`),
    NOW,
    {
      runId: RunId.make(`run:${name}:1`),
      nodeId: NodeId.make(`node:${name}:1`),
      providerThreadId: ProviderThreadId.make(`provider-thread:${name}`),
      cwd,
      ...overrides,
    },
  );

const tooLargeIn = (cwd: string) =>
  new VcsCheckpointSizeLimitError({ operation: "test.capture", cwd, limit: 1, observed: 2 });

it.effect(
  "after a turn over the size limit, turns start without a snapshot and files still rewind",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("oversized", "/repo/oversized");
      const repository = scopeFor("oversized-repository", "/repo/oversized/tracked", {
        kind: "manual",
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
      });
      const oversized = yield* Ref.make(true);
      const cleanHead = yield* Ref.make<string | null>(null);
      const captures = yield* Ref.make<ReadonlyArray<string>>([]);
      const headRefs = new Set<string>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    { name: "fresh", path: "/repo/oversized/fresh", isGitRepository: true },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Effect.succeed(checkpointRef.endsWith("/0") || headRefs.has(checkpointRef)),
              resolveCleanHead: () => Ref.get(cleanHead),
              copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
              captureHeadCheckpoint: ({ checkpointRef }) =>
                Effect.sync(() => {
                  headRefs.add(checkpointRef);
                }),
              markCheckpointScope: ({ markRef }) =>
                Effect.sync(() => {
                  headRefs.add(markRef);
                }),
              restoreCheckpoint: () => Effect.succeed(true),
              deleteCheckpointRefs: () => Effect.void,
              captureCheckpoint: ({ cwd, checkpointRef, anySize }) =>
                Effect.gen(function* () {
                  const name = checkpointRef.slice(checkpointRef.lastIndexOf("/") + 1);
                  yield* Ref.update(captures, (seen) => [...seen, name]);
                  if ((yield* Ref.get(oversized)) && !anySize) return yield* tooLargeIn(cwd);
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const endTurn = (ordinal: number) =>
          checkpoints.capture({
            scope,
            ordinalWithinScope: ordinal,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: ordinal,
            capturedAt: scope.createdAt,
          });

        const refused = yield* endTurn(1);
        assert.strictEqual(refused.status, "error");
        assert.isTrue(yield* checkpoints.hitSizeLimit(refused));
        // The next turn starts without staging the folder only to be refused again.
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1 });
        assert.deepEqual(yield* Ref.get(captures), ["1"]);

        // The snapshot before a rewind is not capped.
        const start = yield* checkpoints.materializeBaselineCheckpoint({
          scope,
          ordinalWithinScope: 0,
          nodeId: scope.nodeId,
          capturedAt: scope.createdAt,
        });
        yield* checkpoints.restore({ targets: [{ scope, checkpoint: start }], scopes: [scope] });
        assert.deepEqual(yield* Ref.get(captures), ["1", "pre-rewind"]);

        // A tracked repository's next turn is recorded even when it ends clean, or a rewind past it
        // would take a later turn's start for the state before it.
        let hitSizeLimit = false;
        const endRepositoryTurn = (
          ordinalWithinScope: number,
          from = repository,
          baselineRecorded = true,
        ) =>
          checkpoints
            .captureRepository({
              scope: from,
              runId: repository.runId!,
              nodeId: repository.nodeId!,
              ordinalWithinScope,
              capturedAt: repository.createdAt,
              baselineCapturedAt: repository.createdAt,
              baselineRecorded,
            })
            .pipe(
              Effect.tap((recorded) =>
                Effect.gen(function* () {
                  hitSizeLimit = Option.isSome(recorded)
                    ? yield* checkpoints.hitSizeLimit(recorded.value.checkpoint)
                    : false;
                }),
              ),
              Effect.map(Option.map(({ checkpoint }) => checkpoint.status)),
            );
        assert.deepEqual(yield* endRepositoryTurn(2), Option.some("error"));
        assert.isTrue(hitSizeLimit);
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(3), Option.some("ready"));

        // So is one whose first refusal in this process came at turn start, as after a restart.
        const thread = { projectId: ProjectId.make("project:oversized"), worktreePath: null };
        const [fresh] = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        yield* Ref.set(cleanHead, null);
        // The thread's own folder is refused as well, which fails the call.
        yield* Effect.flip(checkpoints.captureBaseline({ scope, ordinalWithinScope: 3, thread }));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        // The capture runs again when its events did not commit, and must record the turn again.
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        assert.isTrue(hitSizeLimit);
        // A turn whose start fit has no such mark.
        assert.deepEqual(yield* endRepositoryTurn(6, fresh, false), Option.none());

        // Snapshots at turn start return once a turn fits again.
        yield* Ref.set(captures, []);
        yield* Ref.set(oversized, false);
        const saved = yield* endTurn(2);
        assert.strictEqual(saved.status, "ready");
        // Saved, but its start was not, so its diff still needs explaining.
        assert.isTrue(yield* checkpoints.hitSizeLimit(saved));
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 3 });
        assert.deepEqual(yield* Ref.get(captures), ["2", "3"]);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("a background preparation after a timeout is held to the size limit too", () =>
  Effect.gen(function* () {
    const cwd = "/repo/slow";
    const timeout = new VcsProcessTimeoutError({
      operation: "test.capture",
      command: "git",
      cwd,
      timeoutMs: 30_000,
    });
    const attempts = yield* Ref.make(0);
    // The first preparation times out as well; the second measures the folder and refuses it.
    const prepare = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
      Effect.flatMap((attempt) => Effect.fail(attempt === 2 ? tooLargeIn(cwd) : timeout)),
    );
    let canStage = false;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          Layer.merge(NodeServices.layer, workspaceFoldersTestLayer()),
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            captureCheckpoint: ({ onStagingTimeout }) => {
              if (canStage) return Effect.succeed(null);
              onStagingTimeout?.(prepare);
              return Effect.fail(timeout);
            },
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const rootNodeId = NodeId.make("node:slow");
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("thread:slow"),
        runId: RunId.make("run:slow"),
        rootNodeId,
        providerThreadId: ProviderThreadId.make("provider-thread:slow"),
        cwd,
        createdAt: yield* DateTime.now,
      });
      const capture = (ordinal: number, from = scope) =>
        checkpoints.capture({
          scope: from,
          runId: scope.runId,
          nodeId: rootNodeId,
          ordinalWithinScope: ordinal,
          appRunOrdinal: ordinal,
          capturedAt: scope.createdAt,
        });

      assert.strictEqual((yield* capture(1)).status, "error");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Ref.get(attempts), 1);
      // A timeout alone says nothing about the size.
      const timedOut = yield* capture(2);
      assert.strictEqual(timedOut.status, "error");
      assert.isFalse(yield* checkpoints.hitSizeLimit(timedOut));
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 1);

      canStage = true;
      assert.strictEqual((yield* capture(3)).status, "ready");
      canStage = false;
      assert.strictEqual((yield* capture(4)).status, "error");
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 2);

      // Only the preparation got to measure the folder, so its refusal explains the next timeout.
      const explained = yield* capture(5);
      assert.strictEqual(explained.status, "error");
      assert.isTrue(yield* checkpoints.hitSizeLimit(explained));
      assert.strictEqual(yield* Ref.get(attempts), 2);
      // Another thread in the folder may save its first checkpoint at any size, so it tries itself.
      const other = scopeFor("slow-other", cwd);
      const first = yield* capture(1, other);
      assert.strictEqual(first.status, "error");
      yield* TestClock.adjust(0);
      assert.isFalse(yield* checkpoints.hitSizeLimit(first));
      assert.strictEqual(yield* Ref.get(attempts), 3);
      canStage = true;
      const saved = yield* capture(6);
      assert.strictEqual(saved.status, "ready");
      assert.isFalse(yield* checkpoints.hitSizeLimit(saved));
    }).pipe(Effect.provide(layerTest));
  }),
);
