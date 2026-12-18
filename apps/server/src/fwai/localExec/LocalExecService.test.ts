// fwai: `run_on_local`: who may run, where, with which approval, and what is kept.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  FwaiLocalDeviceId,
  type FwaiLocalExecCard,
  type FwaiLocalExecCardEvent,
  type FwaiLocalExecReport,
  type FwaiLocalExecRequest,
  FwaiLocalExecutionId,
  type FwaiRunOnLocalError,
  type FwaiSyncFlushReport,
  type FwaiSyncFlushRequest,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as FwaiSyncBarrier from "../sync/FwaiSyncBarrier.ts";
import * as LocalExecChannel from "./LocalExecChannel.ts";
import * as LocalExecService from "./LocalExecService.ts";
import { saveCard } from "./localExecStore.ts";
import { environmentLine } from "./localExecText.ts";

const mac = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const otherMac = FwaiLocalDeviceId.make("7c9e6679-7425-40de-944b-e07fc1f90ae7");
const threadId = ThreadId.make("thread-main");
const childId = ThreadId.make("thread-child");
const runId = RunId.make("run-main");
const childRunId = RunId.make("run-child");
const PROJECT_ROOT = "/home/me/workspace/app";

const device = (deviceId = mac, enabled = true): LocalExecChannel.LocalExecOnlineDevice => ({
  info: {
    deviceId,
    name: "Studio Mac",
    environmentId: EnvironmentId.make("mac-local-env"),
    platform: "macos",
    osVersion: "15.2",
    arch: "arm64",
    shell: "zsh",
  },
  status: {
    enabled,
    syncedFolders: [
      { bindingId: "binding0001", remotePath: "/home/me/workspace", localPath: "/Users/me/code" },
    ],
  },
});

const thread = (fields: Partial<Record<string, unknown>> = {}) =>
  ({
    id: threadId,
    projectId: "project-1",
    deletedAt: null,
    runtimeMode: "full-access",
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    ...fields,
  }) as unknown as OrchestrationV2AppThread;

const run = (fields: Partial<Record<string, unknown>> = {}) =>
  ({
    id: runId,
    threadId,
    ordinal: 1,
    status: "running",
    localTarget: mac,
    ...fields,
  }) as unknown as OrchestrationV2Run;

const report = {
  started: (request: FwaiLocalExecRequest): FwaiLocalExecReport => ({
    type: "started",
    executionId: request.executionId,
    cwd: "/Users/me/code/app",
    startedAt: "2026-12-14T00:00:00.000Z",
  }),
  output: (request: FwaiLocalExecRequest, data: string, seq = 0): FwaiLocalExecReport => ({
    type: "output",
    executionId: request.executionId,
    seq,
    stream: "stdout",
    data,
  }),
  exited: (request: FwaiLocalExecRequest, exitCode: number): FwaiLocalExecReport => ({
    type: "finished",
    executionId: request.executionId,
    outcome: { type: "exited", exitCode, signal: null },
    durationMs: 42,
  }),
};

/** A computer that prints `output` and exits with `exitCode`. */
const exits =
  (exitCode: number, ...output: ReadonlyArray<string>): LocalExecChannel.TestDeviceBehavior =>
  (request) =>
    Stream.make(
      report.started(request),
      ...output.map((data, seq) => report.output(request, data, seq)),
      report.exited(request, exitCode),
    );

/** A computer whose command runs until it is cancelled, then reports the kill. */
const hangs: LocalExecChannel.TestDeviceBehavior = (request, cancelled) =>
  Stream.concat(
    Stream.make(report.started(request), report.output(request, "working\n")),
    Stream.fromEffect(cancelled).pipe(
      Stream.map((): FwaiLocalExecReport => ({
        type: "finished",
        executionId: request.executionId,
        outcome: { type: "failed", code: "aborted", message: "Killed." },
        durationMs: 5,
      })),
    ),
  );

type FlushAnswer = Omit<FwaiSyncFlushReport, "requestId">;
const flushed: FlushAnswer = { flushed: true, conflicts: [], problems: [], error: null };

interface Setup {
  readonly threads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly cloud?: boolean;
  readonly logMaxBytes?: number;
  /**
   * How `mac`'s cloud sync answers each flush of its binding of `/home/me/workspace` (null: it
   * never answers); `false` leaves it unconnected. Every flush answers by default.
   */
  readonly sync?: false | ((request: FwaiSyncFlushRequest, count: number) => FlushAnswer | null);
}

const harness = Effect.fn("harness")(function* (setup: Setup = {}) {
  const threads = new Map((setup.threads ?? [thread()]).map((entry) => [entry.id, entry]));
  const runs = [...(setup.runs ?? [run()])];
  const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const test = yield* LocalExecChannel.makeTest;
  const orchestrator = {
    getThreadRecords: (
      id: ThreadId,
      _fields: ReadonlyArray<string>,
      filter?: { readonly runIds?: ReadonlyArray<RunId> },
    ) => {
      // A thread the test did not set up reads as deleted.
      const found = threads.get(id) ?? thread({ id, deletedAt: "2026-12-14T00:00:00.000Z" });
      return Effect.succeed({
        thread: found,
        runs: runs.filter(
          (entry) =>
            entry.threadId === id &&
            (filter?.runIds === undefined || filter.runIds.includes(entry.id)),
        ),
      });
    },
    streamDomainEvents: Stream.fromPubSub(events),
  } as unknown as Orchestrator.OrchestratorV2["Service"];
  const projects = {
    get: () => Effect.succeedSome({ workspaceRoot: PROJECT_ROOT }),
  } as unknown as ProjectStore.ProjectStoreV2["Service"];
  const barrier = yield* FwaiSyncBarrier.make;
  /** What reached the computers, in order: `flush <device>` and `execute <command>`. */
  const timeline: Array<string> = [];
  /** Every flush a computer's sync was asked for, as it arrives. */
  const flushes = yield* Queue.unbounded<FwaiSyncFlushRequest>();
  /** Connects a computer's cloud sync of one folder, answering flushes with `answer`. */
  const connectSync = Effect.fn("connectSync")(function* (
    deviceId: FwaiLocalDeviceId,
    bindingId: string,
    answer: (request: FwaiSyncFlushRequest, count: number) => FlushAnswer | null,
  ) {
    const sessionId = AuthSessionId.make(`session-${deviceId}`);
    const requests = yield* barrier.connect(
      { sessionId },
      { deviceId, bindings: [{ bindingId, remotePath: "/home/me/workspace", ignores: [] }] },
    );
    let count = 0;
    yield* requests.pipe(
      Stream.runForEach((request) => {
        timeline.push(`flush ${deviceId === mac ? "mac" : "other"}`);
        const answered = answer(request, count++);
        return Queue.offer(flushes, request).pipe(
          Effect.andThen(
            answered === null
              ? Effect.void
              : barrier.reportFlush({ sessionId }, { requestId: request.requestId, ...answered }),
          ),
        );
      }),
      Effect.forkScoped,
    );
  });
  if (setup.sync !== false) {
    yield* connectSync(mac, "binding0001", setup.sync ?? (() => flushed));
  }
  const service = yield* LocalExecService.make({
    cloud: setup.cloud ?? true,
    approvalTimeoutMs: 600_000,
    graceMs: 1_000,
    barrierTimeoutMs: 10_000,
    ...(setup.logMaxBytes === undefined ? {} : { logMaxBytes: setup.logMaxBytes }),
  }).pipe(
    Effect.provideService(FwaiSyncBarrier.FwaiSyncBarrier, barrier),
    Effect.provideService(LocalExecChannel.LocalExecChannel, test.channel),
    Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
    Effect.provideService(ProjectStore.ProjectStoreV2, projects),
  );
  // The run watcher subscribes in its own fiber.
  yield* Effect.yieldNow;
  return { service, test, events, threads, runs, barrier, timeline, flushes, connectSync };
});

const owner = { thread: { threadId } };

/** Cards of `threadId` as they change, from a subscription opened now. */
const followCards = Effect.fn("followCards")(function* (
  service: LocalExecService.LocalExecServiceShape,
  id: ThreadId = threadId,
) {
  const queue = yield* Queue.unbounded<FwaiLocalExecCard>();
  const ready = yield* Queue.unbounded<void>();
  yield* service.subscribeCards(id).pipe(
    Stream.runForEach((event: FwaiLocalExecCardEvent) =>
      event.type === "snapshot" ? Queue.offer(ready, undefined) : Queue.offer(queue, event.card),
    ),
    Effect.forkScoped,
  );
  yield* Queue.take(ready);
  return Effect.fn("nextCard")(function* (when: (card: FwaiLocalExecCard) => boolean) {
    for (;;) {
      const card = yield* Queue.take(queue);
      if (when(card)) return card;
    }
  });
});

const failure = <A>(effect: Effect.Effect<A, FwaiRunOnLocalError>) => Effect.flip(effect);

describe("LocalExecService", () => {
  describe("who may run", () => {
    it.effect(
      "refuses another account's turn, a group chat's, a linked environment's and outside clients",
      () =>
        Effect.gen(function* () {
          const collaborator = yield* harness({ runs: [run({ actingAccountId: "account:bob" })] });
          assert.strictEqual(
            (yield* failure(collaborator.service.runOnLocal({ command: "ls" }, owner))).code,
            "not_owner",
          );
          // A subagent or scheduled task of a collaborator's run carries their account the same way.
          const viaRequest = yield* harness();
          assert.strictEqual(
            (yield* failure(
              viaRequest.service.runOnLocal(
                { command: "ls" },
                { ...owner, fwaiRun: { actingAccountId: "account:bob" } },
              ),
            )).code,
            "not_owner",
          );
          const group = yield* harness({ runs: [run({ originBotDeliveryId: "delivery-1" })] });
          assert.strictEqual(
            (yield* failure(group.service.runOnLocal({ command: "ls" }, owner))).code,
            "not_owner",
          );
          const linked = yield* harness({
            threads: [thread({ linkOrigin: { sessionId: "s", label: "peer", access: "auto" } })],
          });
          assert.strictEqual(
            (yield* failure(linked.service.runOnLocal({ command: "ls" }, owner))).code,
            "not_owner",
          );
          const outside = yield* harness();
          assert.strictEqual(
            (yield* failure(outside.service.runOnLocal({ command: "ls" }, {}))).code,
            "not_owner",
          );
          assert.strictEqual(outside.test.requests.length, 0);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("runs the owner's own turn", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness();
        yield* test.connect(device(), exits(0, "hello\n"));
        const result = yield* service.runOnLocal({ command: "echo hello" }, owner);
        assert.strictEqual(result.exitCode, 0);
        assert.strictEqual(result.outputTail, "hello\n");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );
  });

  describe("where it runs", () => {
    it.effect("fails with no_target, offline and disabled_on_device before any card", () =>
      Effect.gen(function* () {
        const none = yield* harness({ runs: [run({ localTarget: undefined })] });
        assert.strictEqual(
          (yield* failure(none.service.runOnLocal({ command: "ls" }, owner))).code,
          "no_target",
        );
        const offline = yield* harness();
        assert.strictEqual(
          (yield* failure(offline.service.runOnLocal({ command: "ls" }, owner))).code,
          "offline",
        );
        const disabled = yield* harness();
        yield* disabled.test.connect(device(mac, false), exits(0));
        assert.strictEqual(
          (yield* failure(disabled.service.runOnLocal({ command: "ls" }, owner))).code,
          "disabled_on_device",
        );
        assert.deepStrictEqual(yield* disabled.service.listCards(threadId), []);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("uses the thread's remembered computer when the turn names none", () =>
      Effect.gen(function* () {
        const { service, test, connectSync } = yield* harness({
          threads: [thread({ fwaiLocalTarget: otherMac })],
          runs: [run({ localTarget: undefined })],
          sync: false,
        });
        yield* connectSync(otherMac, "binding0001", () => flushed);
        yield* test.connect(device(otherMac), exits(0));
        yield* service.runOnLocal({ command: "ls" }, owner);
        assert.strictEqual(test.requests.length, 1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a subagent runs on its parent turn's computer, or its parent thread's", () =>
      Effect.gen(function* () {
        const child = thread({
          id: childId,
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
        });
        const inherited = yield* harness({
          threads: [thread(), child],
          runs: [run({ id: childRunId, threadId: childId, localTarget: otherMac })],
          sync: false,
        });
        yield* inherited.connectSync(otherMac, "binding0001", () => flushed);
        yield* inherited.test.connect(device(otherMac), exits(0));
        yield* inherited.service.runOnLocal({ command: "ls" }, { thread: { threadId: childId } });
        assert.strictEqual(inherited.test.requests[0]?.threadId, childId);

        const remembered = yield* harness({
          threads: [thread({ fwaiLocalTarget: otherMac }), child],
          runs: [run({ id: childRunId, threadId: childId, localTarget: undefined })],
          sync: false,
        });
        yield* remembered.connectSync(otherMac, "binding0001", () => flushed);
        yield* remembered.test.connect(device(otherMac), exits(0));
        yield* remembered.service.runOnLocal({ command: "ls" }, { thread: { threadId: childId } });
        assert.strictEqual(remembered.test.requests.length, 1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "starts in the synced folder, or at home when the thread's folder is not synced",
      () =>
        Effect.gen(function* () {
          const synced = yield* harness();
          yield* synced.test.connect(device(), exits(0));
          const result = yield* synced.service.runOnLocal({ command: "pwd" }, owner);
          assert.deepStrictEqual(synced.test.requests[0]?.base, {
            type: "binding",
            bindingId: "binding0001",
            subPath: "app",
          });
          assert.isFalse(result.environment.unsynced);
          assert.strictEqual(
            environmentLine(result.environment),
            "[macOS 15.2 arm64 · zsh · cwd=/Users/me/code/app]",
          );

          // A worktree of its own is not the synced folder.
          const worktree = yield* harness({
            threads: [thread({ worktreePath: "/home/me/.fwai/worktrees/app/wt-1" })],
          });
          yield* worktree.test.connect(device(), exits(0));
          const unsynced = yield* worktree.service.runOnLocal({ command: "pwd" }, owner);
          assert.deepStrictEqual(worktree.test.requests[0]?.base, { type: "home" });
          assert.isTrue(unsynced.environment.unsynced);
          assert.include(environmentLine(unsynced.environment), "· unsynced]");
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );
  });

  describe("approval", () => {
    it.effect("full access runs without asking", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness();
        yield* test.connect(device(), exits(0));
        yield* service.runOnLocal({ command: "ls" }, owner);
        const [card] = yield* service.listCards(threadId);
        assert.strictEqual(card?.approval, null);
        assert.strictEqual(card?.status, "succeeded");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect.each([
      "auto",
      "auto-accept-edits",
      "approval-required",
    ] satisfies ReadonlyArray<RuntimeMode>)(
      "%s asks before each command, and runs it once approved",
      (mode) =>
        Effect.gen(function* () {
          const { service, test } = yield* harness({ threads: [thread({ runtimeMode: mode })] });
          yield* test.connect(device(), exits(3, "boom\n"));
          const nextCard = yield* followCards(service);
          const call = yield* service
            .runOnLocal({ command: "make test" }, owner)
            .pipe(Effect.forkChild);
          const waiting = yield* nextCard((card) => card.status === "awaiting-approval");
          assert.strictEqual(waiting.approval?.status, "pending");
          assert.strictEqual(waiting.device.environmentId, "mac-local-env");
          assert.strictEqual(test.requests.length, 0);
          assert.deepStrictEqual(
            (yield* service.pendingApprovals).map((card) => card.executionId),
            [waiting.executionId],
          );
          const decided = yield* service.decide({
            executionId: waiting.executionId,
            decision: "approve",
          });
          assert.strictEqual(decided.approval?.status, "approved");
          const result = yield* Fiber.join(call);
          assert.strictEqual(result.exitCode, 3);
          assert.strictEqual(test.requests.length, 1);
          const again = yield* Effect.flip(
            service.decide({ executionId: waiting.executionId, decision: "deny" }),
          );
          assert.strictEqual(again.code, "already_decided");
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a run's ceiling below full access asks too", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness({
          runs: [run({ runtimeModeCeiling: "auto" })],
        });
        yield* test.connect(device(), exits(0));
        const nextCard = yield* followCards(service);
        const call = yield* service.runOnLocal({ command: "ls" }, owner).pipe(Effect.forkChild);
        const waiting = yield* nextCard((card) => card.status === "awaiting-approval");
        yield* service.decide({ executionId: waiting.executionId, decision: "deny" });
        const error = yield* Effect.flip(Fiber.join(call));
        assert.strictEqual(error.code, "denied");
        assert.strictEqual(test.requests.length, 0);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "an unanswered approval expires, and the command's timeout starts after approval",
      () =>
        Effect.gen(function* () {
          const { service, test } = yield* harness({ threads: [thread({ runtimeMode: "auto" })] });
          yield* test.connect(device(), exits(0));
          const nextCard = yield* followCards(service);
          const call = yield* service
            .runOnLocal({ command: "ls", timeoutMs: 1_000 }, owner)
            .pipe(Effect.forkChild);
          yield* nextCard((card) => card.status === "awaiting-approval");
          yield* TestClock.adjust("10 minutes");
          const error = yield* Effect.flip(Fiber.join(call));
          assert.strictEqual(error.code, "timeout");
          assert.strictEqual(error.reason, "approval-expired");
          const [card] = yield* service.listCards(threadId);
          assert.strictEqual(card?.approval?.status, "expired");
          assert.strictEqual(test.requests.length, 0);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a turn that ends cancels its waiting approval", () =>
      Effect.gen(function* () {
        const setup = yield* harness({ threads: [thread({ runtimeMode: "auto" })] });
        yield* setup.test.connect(device(), exits(0));
        const nextCard = yield* followCards(setup.service);
        const call = yield* setup.service
          .runOnLocal({ command: "ls" }, owner)
          .pipe(Effect.forkChild);
        yield* nextCard((card) => card.status === "awaiting-approval");
        yield* PubSub.publish(setup.events, {
          type: "run.updated",
          threadId,
          payload: run({ status: "interrupted" }),
        } as unknown as OrchestrationV2DomainEvent);
        const error = yield* Effect.flip(Fiber.join(call));
        assert.strictEqual(error.code, "aborted");
        assert.strictEqual(error.reason, "turn-ended");
        const [card] = yield* setup.service.listCards(threadId);
        assert.strictEqual(card?.approval?.status, "cancelled");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );
  });

  describe("running", () => {
    it.effect("the owner stops a running command; the computer is told to kill it", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness();
        yield* test.connect(device(), hangs);
        const nextCard = yield* followCards(service);
        const call = yield* service
          .runOnLocal({ command: "sleep 100" }, owner)
          .pipe(Effect.forkChild);
        const running = yield* nextCard((card) => card.startedAt !== null);
        yield* service.abort({ executionId: running.executionId });
        const error = yield* Effect.flip(Fiber.join(call));
        assert.strictEqual(error.code, "aborted");
        assert.strictEqual(error.reason, "user-aborted");
        assert.deepStrictEqual(test.cancels, [running.executionId]);
        assert.include(error.message, "[macOS 15.2 arm64 · zsh");
        const stopped = yield* Effect.flip(service.abort({ executionId: running.executionId }));
        assert.strictEqual(stopped.code, "not_running");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a computer that goes away mid-command fails it as offline", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness();
        yield* test.connect(device(), (request) =>
          Stream.concat(
            Stream.make(report.started(request)),
            Stream.fail(new LocalExecChannel.LocalExecChannelOffline({ deviceId: mac })),
          ),
        );
        assert.strictEqual(
          (yield* failure(service.runOnLocal({ command: "ls" }, owner))).code,
          "offline",
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("keeps the full log up to its cap, and the agent gets the tail", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness({ logMaxBytes: 10 });
        yield* test.connect(device(), exits(0, "héllo ", "wörld\n"));
        const result = yield* service.runOnLocal({ command: "echo" }, owner);
        assert.strictEqual(result.outputTail, "héllo wörld\n");
        assert.isTrue(result.log.capped);
        assert.isAtMost(result.log.bytes, 10);
        const chunk = yield* service.readLog({ executionId: result.executionId });
        assert.strictEqual(chunk.data, "héllo wö");
        assert.strictEqual(chunk.nextOffset, result.log.bytes);
        assert.isTrue(chunk.complete);
        assert.isTrue(chunk.capped);
        const part = yield* service.readLog({
          executionId: result.executionId,
          offset: 0,
          limitBytes: 2,
        });
        // "h" and the first byte of "é": only whole characters come back.
        assert.strictEqual(part.data, "h");
        assert.strictEqual(part.nextOffset, 1);
        assert.isFalse(part.complete);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("ends what a restart left behind", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const executionId = FwaiLocalExecutionId.make("left-over");
        yield* saveCard(sql, {
          executionId,
          threadId,
          runId,
          device: { deviceId: mac, name: "Studio Mac" },
          command: "ls",
          cwd: null,
          resolvedCwd: null,
          unsynced: false,
          status: "awaiting-approval",
          approval: {
            status: "pending",
            requestedAt: "2026-12-14T00:00:00.000Z",
            expiresAt: "2026-12-14T00:10:00.000Z",
            decidedAt: null,
          },
          exitCode: null,
          failure: null,
          outputTail: "",
          truncated: false,
          log: null,
          syncWarnings: [],
          createdAt: "2026-12-14T00:00:00.000Z",
          startedAt: null,
          finishedAt: null,
          durationMs: null,
        });
        const { service } = yield* harness();
        const [card] = yield* service.listCards(threadId);
        assert.strictEqual(card?.status, "failed");
        assert.strictEqual(card?.approval?.status, "cancelled");
        assert.strictEqual(card?.failure?.reason, "environment-restarted");
        assert.deepStrictEqual(yield* service.pendingApprovals, []);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );
  });

  describe("turn note", () => {
    it.effect("is attached the first time and again only when the computer changes", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness();
        const turn = { threadId, runId, fresh: false };
        const first = yield* service.forTurn(turn);
        assert.include(first?.text ?? "", "not connected");
        yield* first!.commit;
        assert.isNull(yield* service.forTurn(turn));

        // From no available computer to one.
        yield* test.connect(device(), exits(0));
        const online = yield* service.forTurn(turn);
        assert.include(online?.text ?? "", '"Studio Mac" (macOS 15.2 arm64, zsh)');
        assert.include(online?.text ?? "", "synced to /Users/me/code/app");
        yield* online!.commit;
        assert.isNull(yield* service.forTurn(turn));

        // A provider that lost its history is told again.
        assert.isNotNull(yield* service.forTurn({ ...turn, fresh: true }));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "says when no computer is chosen, and says nothing outside a cloud environment or to another account's turn",
      () =>
        Effect.gen(function* () {
          const none = yield* harness({ runs: [run({ localTarget: undefined })] });
          yield* none.test.connect(device(), exits(0));
          assert.include(
            (yield* none.service.forTurn({ threadId, runId, fresh: false }))?.text ?? "",
            "no_target",
          );
          const local = yield* harness({ cloud: false });
          assert.isNull(yield* local.service.forTurn({ threadId, runId, fresh: false }));
          const collaborator = yield* harness({ runs: [run({ actingAccountId: "account:bob" })] });
          assert.isNull(yield* collaborator.service.forTurn({ threadId, runId, fresh: false }));
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );
  });

  describe("one at a time per synced folder", () => {
    /** A computer whose commands each log their start, then finish once `gate` opens. */
    const gated =
      (
        log: Array<string>,
        gate: Deferred.Deferred<void>,
        arrived: Queue.Queue<string>,
      ): LocalExecChannel.TestDeviceBehavior =>
      (request) =>
        Stream.unwrap(
          Effect.gen(function* () {
            log.push(`start ${request.command}`);
            yield* Queue.offer(arrived, request.command);
            return Stream.concat(
              Stream.make(report.started(request)),
              Stream.fromEffect(
                Deferred.await(gate).pipe(
                  Effect.andThen(Effect.sync(() => log.push(`end ${request.command}`))),
                  Effect.as(report.exited(request, 0)),
                ),
              ),
            );
          }),
        );

    it.effect("runs a computer's commands on one synced folder in turn", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness();
        const log: Array<string> = [];
        const gate = yield* Deferred.make<void>();
        const arrived = yield* Queue.unbounded<string>();
        yield* test.connect(device(), gated(log, gate, arrived));
        const nextCard = yield* followCards(service);
        const first = yield* service.runOnLocal({ command: "a" }, owner).pipe(Effect.forkChild);
        assert.strictEqual(yield* Queue.take(arrived), "a");
        const second = yield* service.runOnLocal({ command: "b" }, owner).pipe(Effect.forkChild);
        yield* nextCard((card) => card.command === "b");
        assert.deepStrictEqual(log, ["start a"]);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        assert.deepStrictEqual(log, ["start a", "end a", "start b", "end b"]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("runs unsynced commands side by side", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness();
        const log: Array<string> = [];
        const gate = yield* Deferred.make<void>();
        const arrived = yield* Queue.unbounded<string>();
        const unsynced = device();
        yield* test.connect(
          { ...unsynced, status: { ...unsynced.status, syncedFolders: [] } },
          gated(log, gate, arrived),
        );
        const first = yield* service.runOnLocal({ command: "a" }, owner).pipe(Effect.forkChild);
        const second = yield* service.runOnLocal({ command: "b" }, owner).pipe(Effect.forkChild);
        yield* Queue.take(arrived);
        yield* Queue.take(arrived);
        assert.sameMembers(log, ["start a", "start b"]);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a command stopped while it waits its turn never reaches the computer", () =>
      Effect.gen(function* () {
        const { service, test } = yield* harness();
        const log: Array<string> = [];
        const gate = yield* Deferred.make<void>();
        const arrived = yield* Queue.unbounded<string>();
        yield* test.connect(device(), gated(log, gate, arrived));
        const nextCard = yield* followCards(service);
        const first = yield* service.runOnLocal({ command: "a" }, owner).pipe(Effect.forkChild);
        yield* Queue.take(arrived);
        const second = yield* service.runOnLocal({ command: "b" }, owner).pipe(Effect.forkChild);
        const waiting = yield* nextCard((card) => card.command === "b");
        yield* service.abort({ executionId: waiting.executionId });
        const error = yield* Effect.flip(Fiber.join(second));
        assert.strictEqual(error.code, "aborted");
        assert.strictEqual(error.reason, "user-aborted");
        assert.deepStrictEqual(test.cancels, []);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        assert.deepStrictEqual(log, ["start a", "end a"]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );
  });

  describe("sync barriers", () => {
    type AfterSync = Extract<FwaiLocalExecReport, { readonly type: "finished" }>["afterSync"];
    /** A computer that logs the command to `timeline`, then exits with `afterSync` reported. */
    const runs =
      (
        timeline: Array<string>,
        exitCode: number,
        afterSync: AfterSync = { type: "checked", hold: null },
      ): LocalExecChannel.TestDeviceBehavior =>
      (request) =>
        Stream.unwrap(
          Effect.sync(() => {
            timeline.push(`execute ${request.command}`);
            return Stream.make(report.started(request), report.output(request, "done\n"), {
              type: "finished" as const,
              executionId: request.executionId,
              outcome: { type: "exited" as const, exitCode, signal: null },
              durationMs: 42,
              ...(afterSync === undefined ? {} : { afterSync }),
            });
          }),
        );
    const pending = {
      deletions: 900,
      total: 1000,
      sample: ["src/a.ts"],
      since: "2026-12-14T00:00:00.000Z",
    };
    const conflict = { root: "src/app.ts", localChanges: [], cloudChanges: [] };

    it.effect(
      "flushes the cloud's changes to the computer first, and the command's back before the result",
      () =>
        Effect.gen(function* () {
          const { service, test, timeline } = yield* harness();
          yield* test.connect(device(), runs(timeline, 0));
          const nextCard = yield* followCards(service);
          const result = yield* service.runOnLocal({ command: "cat new-file" }, owner);
          // The command ran only after the cloud's files reached the computer, and the agent got
          // its result only after the command's files reached the cloud.
          assert.deepStrictEqual(timeline, ["flush mac", "execute cat new-file", "flush mac"]);
          assert.strictEqual(result.exitCode, 0);
          assert.isFalse(result.environment.unsynced);
          assert.deepStrictEqual(result.syncWarnings, []);
          const statuses: Array<string> = [];
          for (;;) {
            const card = yield* nextCard(() => true);
            if (statuses.at(-1) !== card.status) statuses.push(card.status);
            if (card.status === "succeeded") break;
          }
          assert.deepStrictEqual(statuses, [
            "running",
            "syncing",
            "running",
            "syncing",
            "succeeded",
          ]);
          // The request names the folder, so the computer re-reads it around the command.
          assert.deepStrictEqual(test.requests[0]?.base, {
            type: "binding",
            bindingId: "binding0001",
            subPath: "app",
          });
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "only the target computer is flushed; another one being offline does not matter",
      () =>
        Effect.gen(function* () {
          const { service, test, timeline, connectSync } = yield* harness();
          // Another computer synced the same folder, then went away.
          const away = yield* Scope.make();
          yield* connectSync(otherMac, "binding0002", () => flushed).pipe(Scope.provide(away));
          yield* Scope.close(away, Exit.void);
          yield* test.connect(device(), runs(timeline, 0));
          const result = yield* service.runOnLocal({ command: "make" }, owner);
          assert.strictEqual(result.exitCode, 0);
          assert.deepStrictEqual(timeline, ["flush mac", "execute make", "flush mac"]);
          // Online, it is still not asked.
          yield* connectSync(otherMac, "binding0002", () => flushed);
          yield* service.runOnLocal({ command: "make" }, owner);
          assert.notInclude(timeline, "flush other");
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a thread in its own worktree is unsynced and skips the barriers", () =>
      Effect.gen(function* () {
        const { service, test, timeline } = yield* harness({
          threads: [thread({ worktreePath: "/home/me/.fwai/worktrees/app/feature" })],
        });
        yield* test.connect(device(), runs(timeline, 0));
        const result = yield* service.runOnLocal({ command: "ls" }, owner);
        assert.isTrue(result.environment.unsynced);
        assert.deepStrictEqual(test.requests[0]?.base, { type: "home" });
        assert.deepStrictEqual(timeline, ["execute ls"]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect.each([
      [{ reason: "git-local", repo: "" } as const, "git-local"],
      [{ reason: "git-cloud" } as const, "git-cloud"],
      [{ reason: "deletions", pending } as const, "sync-paused"],
    ] as const)("runs nothing while sync is held (%j)", ([hold, reason]) =>
      Effect.gen(function* () {
        const { service, test, timeline } = yield* harness({
          sync: () => ({ ...flushed, flushed: false, hold }),
        });
        yield* test.connect(device(), runs(timeline, 0));
        const error = yield* failure(service.runOnLocal({ command: "npm test" }, owner));
        assert.strictEqual(error.code, "sync_barrier_failed");
        assert.strictEqual(error.reason, reason);
        assert.strictEqual(test.requests.length, 0);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("runs nothing when the flush fails, times out, or the computer's sync is down", () =>
      Effect.gen(function* () {
        const paused = yield* harness({
          sync: () => ({ ...flushed, flushed: false, paused: true }),
        });
        yield* paused.test.connect(device(), runs(paused.timeline, 0));
        assert.strictEqual(
          (yield* failure(paused.service.runOnLocal({ command: "ls" }, owner))).reason,
          "sync-paused",
        );
        const broken = yield* harness({
          sync: () => ({ ...flushed, flushed: false, error: "boom" }),
        });
        yield* broken.test.connect(device(), runs(broken.timeline, 0));
        assert.strictEqual(
          (yield* failure(broken.service.runOnLocal({ command: "ls" }, owner))).reason,
          "barrier-error",
        );
        const down = yield* harness({ sync: false });
        yield* down.test.connect(device(), runs(down.timeline, 0));
        assert.strictEqual(
          (yield* failure(down.service.runOnLocal({ command: "ls" }, owner))).reason,
          "sync-not-connected",
        );
        const silent = yield* harness({ sync: () => null });
        yield* silent.test.connect(device(), runs(silent.timeline, 0));
        const waiting = yield* failure(silent.service.runOnLocal({ command: "ls" }, owner)).pipe(
          Effect.forkChild,
        );
        // The flush's timeout starts before the computer sees the request.
        yield* Queue.take(silent.flushes);
        yield* TestClock.adjust("10 seconds");
        const timedOut = yield* Fiber.join(waiting);
        assert.strictEqual(timedOut.code, "sync_barrier_failed");
        assert.strictEqual(timedOut.reason, "barrier-timeout");
        for (const setup of [paused, broken, down, silent]) {
          assert.strictEqual(setup.test.requests.length, 0);
        }
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "a command's mass deletion is held: nothing goes back to the cloud, the agent is told",
      () =>
        Effect.gen(function* () {
          const { service, test, timeline } = yield* harness();
          yield* test.connect(
            device(),
            runs(timeline, 0, { type: "checked", hold: { reason: "deletions", pending } }),
          );
          const result = yield* service.runOnLocal({ command: "rm -rf src" }, owner);
          assert.deepStrictEqual(timeline, ["flush mac", "execute rm -rf src"]);
          assert.deepStrictEqual(result.syncWarnings, [{ type: "deletions-held", pending }]);
          const [card] = yield* service.listCards(threadId);
          assert.deepStrictEqual(card?.syncWarnings, [{ type: "deletions-held", pending }]);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("reports open conflicts before and after the command", () =>
      Effect.gen(function* () {
        const { service, test, timeline } = yield* harness({
          sync: () => ({ ...flushed, conflicts: [conflict] }),
        });
        yield* test.connect(device(), runs(timeline, 0));
        const result = yield* service.runOnLocal({ command: "ls" }, owner);
        assert.deepStrictEqual(
          result.syncWarnings.map((warning) => warning.type === "conflicts" && warning.phase),
          ["before", "after"],
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a command whose changes cannot go back fails with its exit code and output", () =>
      Effect.gen(function* () {
        const flushAfter = yield* harness({
          sync: (_request, count) => (count === 0 ? flushed : { ...flushed, error: "disk full" }),
        });
        yield* flushAfter.test.connect(device(), runs(flushAfter.timeline, 0));
        const failed = yield* failure(flushAfter.service.runOnLocal({ command: "make" }, owner));
        assert.strictEqual(failed.reason, "barrier-error");
        assert.include(failed.message, "exited with code 0");
        assert.include(failed.message, "stale copy");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "a git hold left on the computer after the command is waited through, not a failure",
      () =>
        Effect.gen(function* () {
          const { service, test, timeline } = yield* harness();
          yield* test.connect(
            device(),
            runs(timeline, 2, { type: "checked", hold: { reason: "git-local", repo: "" } }),
          );
          const result = yield* service.runOnLocal({ command: "git pull" }, owner);
          assert.strictEqual(result.exitCode, 2);
          // The flush after the command waits through the computer's git hold on its own.
          assert.deepStrictEqual(timeline, ["flush mac", "execute git pull", "flush mac"]);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "the flush after the command settles as a handoff and the agent hears what it settled",
      () =>
        Effect.gen(function* () {
          const settled = {
            id: "e1",
            bindingId: "binding0001",
            at: "2026-12-14T00:00:00.000Z",
            type: "conflict-resolved" as const,
            path: "src/gen.ts",
            savedAs: null,
            device: "mac",
            winner: "local" as const,
            copy: { side: "cloud" as const, id: "20261214T000000Z-0a0b0c0d" },
          };
          const { service, test, timeline, flushes } = yield* harness({
            sync: (_request, count) => (count === 1 ? { ...flushed, events: [settled] } : flushed),
          });
          yield* test.connect(device(), runs(timeline, 0));
          const result = yield* service.runOnLocal({ command: "make gen" }, owner);
          const [before, after] = [yield* Queue.take(flushes), yield* Queue.take(flushes)];
          assert.isUndefined(before.handoff);
          assert.isTrue(after.handoff);
          assert.strictEqual(after.timeoutMs, 10_000);
          assert.deepStrictEqual(result.syncEvents, [settled]);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a stopped command still syncs back, and says so when that failed too", () =>
      Effect.gen(function* () {
        const { service, test, timeline } = yield* harness({
          sync: (_request, count) => (count === 0 ? flushed : { ...flushed, error: "disk full" }),
        });
        yield* test.connect(device(), hangs);
        const nextCard = yield* followCards(service);
        const call = yield* service
          .runOnLocal({ command: "sleep 100" }, owner)
          .pipe(Effect.forkChild);
        const running = yield* nextCard((card) => card.startedAt !== null);
        yield* service.abort({ executionId: running.executionId });
        const error = yield* Effect.flip(Fiber.join(call));
        assert.strictEqual(error.code, "aborted");
        assert.include(error.message, "stale copy");
        assert.deepStrictEqual(timeline, ["flush mac", "flush mac"]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a stop waits for the computer to report the command ended before syncing back", () =>
      Effect.gen(function* () {
        const { service, test, timeline } = yield* harness();
        yield* test.connect(device(), (request, cancelled) =>
          Stream.concat(
            Stream.make(report.started(request)),
            Stream.fromEffect(cancelled).pipe(
              Stream.map((): FwaiLocalExecReport => {
                timeline.push("killed and re-read");
                return {
                  type: "finished",
                  executionId: request.executionId,
                  outcome: { type: "failed", code: "aborted", message: "Killed." },
                  durationMs: 5,
                  afterSync: { type: "checked", hold: null },
                };
              }),
            ),
          ),
        );
        const nextCard = yield* followCards(service);
        const call = yield* service
          .runOnLocal({ command: "rm -rf src" }, owner)
          .pipe(Effect.forkChild);
        const running = yield* nextCard((card) => card.startedAt !== null);
        yield* service.abort({ executionId: running.executionId });
        const error = yield* Effect.flip(Fiber.join(call));
        assert.strictEqual(error.reason, "user-aborted");
        assert.deepStrictEqual(timeline, ["flush mac", "killed and re-read", "flush mac"]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect("a stop whose re-read failed on the computer syncs nothing back and says so", () =>
      Effect.gen(function* () {
        const { service, test, timeline } = yield* harness();
        yield* test.connect(device(), (request, cancelled) =>
          Stream.concat(
            Stream.make(report.started(request)),
            Stream.fromEffect(cancelled).pipe(
              Stream.map((): FwaiLocalExecReport => ({
                type: "finished",
                executionId: request.executionId,
                outcome: { type: "failed", code: "aborted", message: "Killed." },
                durationMs: 5,
                afterSync: { type: "failed", message: "EACCES" },
              })),
            ),
          ),
        );
        const nextCard = yield* followCards(service);
        const call = yield* service.runOnLocal({ command: "make" }, owner).pipe(Effect.forkChild);
        const running = yield* nextCard((card) => card.startedAt !== null);
        yield* service.abort({ executionId: running.executionId });
        const error = yield* Effect.flip(Fiber.join(call));
        assert.strictEqual(error.reason, "user-aborted");
        assert.include(error.message, "could not be re-read (EACCES)");
        assert.deepStrictEqual(timeline, ["flush mac"]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "a stop the computer never confirms syncs nothing back and says the copy is stale",
      () =>
        Effect.gen(function* () {
          const { service, test, timeline } = yield* harness();
          yield* test.connect(device(), (request) =>
            Stream.concat(Stream.make(report.started(request)), Stream.never),
          );
          const nextCard = yield* followCards(service);
          const call = yield* service.runOnLocal({ command: "make" }, owner).pipe(Effect.forkChild);
          const running = yield* nextCard((card) => card.startedAt !== null);
          yield* service.abort({ executionId: running.executionId });
          yield* TestClock.adjust("2 seconds");
          const error = yield* Effect.flip(Fiber.join(call));
          assert.strictEqual(error.code, "aborted");
          assert.include(error.message, "did not confirm the command stopped");
          assert.deepStrictEqual(timeline, ["flush mac"]);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "a command that timed out on the computer is told when its changes did not go back",
      () =>
        Effect.gen(function* () {
          const { service, test } = yield* harness({
            sync: (_request, count) => (count === 0 ? flushed : { ...flushed, error: "disk full" }),
          });
          yield* test.connect(device(), (request) =>
            Stream.make(report.started(request), {
              type: "finished" as const,
              executionId: request.executionId,
              outcome: {
                type: "failed" as const,
                code: "timeout" as const,
                message: "The command ran past 10 ms.",
              },
              durationMs: 10,
              afterSync: { type: "checked" as const, hold: null },
            }),
          );
          const error = yield* failure(service.runOnLocal({ command: "make" }, owner));
          assert.strictEqual(error.code, "timeout");
          assert.include(error.message, "ran past");
          assert.include(error.message, "stale copy");
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );
  });
});
