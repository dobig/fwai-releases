// The jobs over the server's own tables, migrations and projection store: what a stand-in for them
// would let through.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { itemsOf } from "./jobModel.ts";
import { makeJobWorldOn, WINDOW } from "./jobWorld.testkit.ts";

const layerServer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const instanceId = ProviderInstanceId.make("codex");

const makeServer = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const world = yield* makeJobWorldOn({
    projections,
    database: yield* SqlClient.SqlClient,
  });
  let events = 0;
  const event = () => EventId.make(`event:${(events += 1)}`);

  const putThread = Effect.fnUntraced(function* (
    id: ThreadId,
    parent: ThreadId | null,
    deleted = false,
  ) {
    const at = yield* DateTime.now;
    const thread: OrchestrationV2AppThread = {
      id,
      projectId: ProjectId.make("project"),
      title: "Work",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: parent,
        relationshipToParent: parent === null ? null : "subagent",
        rootThreadId: parent ?? id,
      },
      forkedFrom: null,
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: deleted ? at : null,
    };
    yield* projections.apply({
      id: event(),
      type: deleted ? "thread.deleted" : "thread.created",
      threadId: id,
      occurredAt: at,
      payload: thread,
    });
  });
  const putRun = Effect.fnUntraced(function* (
    threadId: ThreadId,
    status: OrchestrationV2Run["status"],
  ) {
    const at = yield* DateTime.now;
    const runId = RunId.make(IdAllocator.derive.run({ threadId, ordinal: 1 }));
    const payload: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${threadId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at,
      startedAt: at,
      completedAt: status === "running" ? null : at,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* projections.apply({
      id: event(),
      type: "run.updated",
      threadId,
      runId,
      occurredAt: at,
      payload,
    });
    return runId;
  });
  const writes = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId, ordinal: number) {
    const at = yield* DateTime.now;
    const payload = {
      id: TurnItemId.make(`${threadId}:${ordinal}`),
      threadId,
      runId,
      nodeId: NodeId.make(`${threadId}:node`),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "command_execution",
      input: "ls",
    } satisfies OrchestrationV2TurnItem;
    yield* projections.apply({
      id: event(),
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: at,
      payload,
    });
  });
  yield* putThread(WINDOW, null);
  return { world, putThread, putRun, writes };
});

it.layer(layerServer)("jobs over the server's own store", (it) => {
  it.effect("a thread that is not there yet stops no check of the job", () =>
    Effect.gen(function* () {
      const { world, putThread, putRun } = yield* makeServer;
      const { child: owner } = yield* world.delegate(
        WINDOW,
        "a",
        { name: "a", result: "a" },
        { sent: false },
      );
      yield* putThread(owner, WINDOW);
      yield* putRun(owner, "running");
      const helper = yield* world.delegate(owner, "look", { step: "look" }, { sent: false });
      // The helper is written down and not sent; the owner's end must be taken in all the same.
      yield* putRun(owner, "completed");
      yield* world.jobs().reconcile(1);
      let job = yield* world.job("J1");
      assert.equal(job.runs[0]?.status, "ok");
      assert.equal(job.runs[1]?.status, "running");
      yield* TestClock.adjust(Duration.minutes(2));
      yield* world.jobs().checkRunning;
      job = yield* world.job("J1");
      assert.equal(job.runs.find((run) => run.threadId === helper.child)?.status, "lost");
      assert.equal(job.job.state, "error");
      const next = yield* world.delegate(WINDOW, "b", { id: "J1" }, { sent: false });
      yield* putThread(next.child, WINDOW);
      yield* putRun(next.child, "running");
      yield* world.jobs().reconcile(1);
      yield* putThread(next.child, WINDOW, true);
      yield* TestClock.adjust(Duration.minutes(2));
      yield* world.jobs().reconcile(1);
      job = yield* world.job("J1");
      assert.equal(job.runs.at(-1)?.status, "lost");
    }),
  );
});

it.layer(layerServer)("the record of a job", (it) => {
  it.effect("takes one report after the other, also when only its items changed", () =>
    Effect.gen(function* () {
      const { world, putThread, putRun } = yield* makeServer;
      const { child: owner } = yield* world.delegate(
        WINDOW,
        "a",
        { name: "a", result: "a" },
        { sent: false },
      );
      yield* putThread(owner, WINDOW);
      yield* putRun(owner, "running");
      const helper = yield* world.delegate(owner, "look", { step: "look" }, { sent: false });
      yield* putThread(helper.child, owner);
      yield* putRun(helper.child, "running");
      yield* world.says("也看看移动端", helper.child);
      const seen = yield* world.jobs().reportSteps(owner, []);
      assert.deepEqual(seen.newFromUser, ["也看看移动端"]);
      for (const status of ["running", "done"] as const) {
        yield* world.jobs().reportSteps(owner, [{ key: "s1", status }]);
      }
      const steps = itemsOf(yield* world.job("J1"), "step");
      assert.equal(steps.find(({ ref }) => ref === "s1")?.status, "done");
    }),
  );
});

it.layer(layerServer)("how long nothing was heard", (it) => {
  it.effect("is told from every run, however much another has written", () =>
    Effect.gen(function* () {
      const { world, putThread, putRun, writes } = yield* makeServer;
      const { child: owner } = yield* world.delegate(
        WINDOW,
        "a",
        { name: "a", result: "a" },
        { sent: false },
      );
      yield* putThread(owner, WINDOW);
      const ownerRun = yield* putRun(owner, "running");
      for (let ordinal = 1; ordinal <= 30; ordinal++) yield* writes(owner, ownerRun, ordinal);
      yield* TestClock.adjust(Duration.minutes(35));
      yield* world.jobs().reconcile(1);
      assert.isDefined((yield* world.job("J1")).job.body.quietSince);
      const { child: helper } = yield* world.delegate(
        owner,
        "look",
        { step: "look" },
        { sent: false },
      );
      yield* putThread(helper, owner);
      const helperRun = yield* putRun(helper, "running");
      // It has written nothing yet, but has just begun.
      yield* world.jobs().reconcile(1);
      assert.isUndefined((yield* world.job("J1")).job.body.quietSince);
      yield* TestClock.adjust(Duration.minutes(32));
      yield* writes(helper, helperRun, 1);
      yield* world.jobs().reconcile(1);
      assert.isUndefined((yield* world.job("J1")).job.body.quietSince);
      yield* TestClock.adjust(Duration.minutes(31));
      yield* world.jobs().reconcile(1);
      assert.isDefined((yield* world.job("J1")).job.body.quietSince);
    }),
  );
});
