import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import ScheduledTaskThreads from "../../persistence/fwai/Migrations/013_ScheduledTaskThreads.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";

// fwai: which threads the lists keep in Automations.

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for list placement"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "automation-threads" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
).pipe(Layer.provide(NodeCrypto.layer));

const taskId = ScheduledTaskId.make("task:nightly");
let commandCount = 0;
const nextId = (prefix: string) => `${prefix}-${(commandCount += 1)}`;

const createThread = (threadId: ThreadId, scheduledTaskId?: ScheduledTaskId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(nextId("create")),
      threadId,
      projectId: ProjectId.make("project:automations"),
      title: "Nightly",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "mcp",
      initialMessage: {
        messageId: MessageId.make(nextId("message")),
        text: "Run the nightly report",
        attachments: [],
        ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
      },
    });
  });

const sendScheduled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const id = nextId("bound");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text: "Bound task prompt",
      attachments: [],
      modelSelection,
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: taskId,
      dispatchMode: { type: "queue_after_active" },
    });
  });

const shellTaskIds = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const shell = yield* projections.getThreadShell(threadId);
    const listed = (yield* projections.getShellSnapshot()).threads.find(
      (thread) => thread.id === threadId,
    );
    const fromProjection = ProjectionStore.threadShellFromProjection(
      yield* projections.getThreadProjection(threadId),
    );
    return [
      shell?.fwaiScheduledTaskId,
      listed?.fwaiScheduledTaskId,
      fromProjection.fwaiScheduledTaskId,
    ];
  });

it.effect("records the task on a thread its run opens, on every shell read", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:opened-by-task");
    yield* createThread(threadId, taskId);
    assert.deepEqual(yield* shellTaskIds(threadId), [taskId, taskId, taskId]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves a bound task's target thread unmarked", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:bound-target");
    yield* createThread(threadId);
    yield* sendScheduled(threadId);
    assert.deepEqual(yield* shellTaskIds(threadId), [undefined, undefined, undefined]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("pages the Automations lane apart from Settled, and reads only unarchived threads", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const opened = ThreadId.make("thread:lane-automation");
    const archived = ThreadId.make("thread:lane-archived");
    const user = ThreadId.make("thread:lane-user");
    yield* createThread(opened, taskId);
    yield* createThread(archived, taskId);
    yield* createThread(user);
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make(nextId("archive")),
      threadId: archived,
    });
    // A run is queued, which refuses a settle command; the listing reads the stored state.
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.settledOverride', 'settled',
        '$.settledAt', '2026-01-01T00:00:00.000Z')
      WHERE thread_id IN (${opened}, ${archived}, ${user})
    `;
    const list = (fwaiAutomations?: boolean) =>
      projections
        .listOlderSettledThreads({
          before: { settledAt: "2027-01-01T00:00:00.000Z" },
          limit: 25,
          ...(fwaiAutomations === undefined ? {} : { fwaiAutomations }),
        })
        .pipe(Effect.map((listing) => listing.threadIds.map(String)));
    const lane = (yield* list(true)).filter((id) => id.startsWith("thread:lane-"));
    const settled = (yield* list()).filter((id) => id.startsWith("thread:lane-"));
    assert.deepEqual(lane, [opened]);
    assert.deepEqual(settled, [user]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("backfills threads opened before the task was recorded, by their first message", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const opened = ThreadId.make("thread:historical-automation");
    const bound = ThreadId.make("thread:historical-bound");
    yield* createThread(opened, taskId);
    yield* createThread(bound);
    yield* sendScheduled(bound);
    // What an older server stored for the thread its task opened. The test clock gives every
    // message the same time, so the order they were written decides which came first.
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_remove(payload_json, '$.fwaiScheduledTaskId')
    `;
    yield* ScheduledTaskThreads;
    // Running it again changes nothing.
    yield* ScheduledTaskThreads;

    const rows = yield* sql<{ readonly thread_id: string; readonly task_id: string | null }>`
      SELECT thread_id, json_extract(payload_json, '$.fwaiScheduledTaskId') AS task_id
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN (${opened}, ${bound})
      ORDER BY thread_id
    `;
    assert.deepEqual(
      rows.map((row) => [row.thread_id, row.task_id]),
      [
        [opened, taskId],
        [bound, null],
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);
