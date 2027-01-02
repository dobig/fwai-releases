import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

const layer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 28, 10, minute));
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };

const createThread = Effect.fn(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: at(0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:agent"),
      title: "Agent",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: at(0),
      updatedAt: at(0),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
});

/** A run that ends at `ordinal` minutes if it is over; `check` is a scheduled one, which says nothing. */
const createRun = Effect.fn(function* (
  threadId: ThreadId,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  check = false,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  const userMessageId = MessageId.make(`message:${runId}`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: at(ordinal),
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId,
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at(0),
      startedAt: status === "queued" ? null : at(0),
      completedAt: status === "queued" || status === "running" ? null : at(ordinal),
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  if (!check) return;
  yield* store.apply({
    id: EventId.make(`event:${userMessageId}`),
    type: "message.updated",
    threadId,
    runId,
    occurredAt: at(ordinal),
    payload: {
      createdBy: "agent",
      creationSource: "server",
      id: userMessageId,
      threadId,
      runId,
      nodeId: null,
      role: "user",
      text: "Check in",
      attachments: [],
      streaming: false,
      scheduledTaskId: ScheduledTaskId.make("task:check"),
      createdAt: at(ordinal),
      updatedAt: at(ordinal),
    },
  });
});

it.effect(
  "names the agent window's last reply behind runs that have none, and no other thread's",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const replyAt = Effect.fn(function* (threadId: ThreadId) {
        const stored = yield* store.getThreadShell(threadId);
        const loaded = ProjectionStore.threadShellFromProjection(
          yield* store.getThreadProjection(threadId),
        );
        assert.deepEqual(stored?.fwaiAgentReplyAt, loaded.fwaiAgentReplyAt);
        return stored?.fwaiAgentReplyAt;
      });
      const window = ThreadId.make("personal-agent-00000001-0000-4000-8000-000000000000");
      yield* createThread(window);
      assert.isNull(yield* replyAt(window));
      yield* createRun(window, 1, "completed");
      yield* createRun(window, 2, "completed");
      yield* createRun(window, 3, "interrupted");
      yield* createRun(window, 4, "completed", true);
      yield* createRun(window, 5, "running");
      yield* createRun(window, 6, "queued");
      assert.deepEqual(yield* replyAt(window), at(2));

      const other = ThreadId.make("thread:other");
      yield* createThread(other);
      yield* createRun(other, 1, "completed");
      assert.isUndefined(yield* replyAt(other));
    }).pipe(Effect.provide(layer)),
);
