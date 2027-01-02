import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  ThreadManagementService,
  ThreadManagementThreadArchivedError,
  ThreadManagementThreadNotFoundError,
  ThreadManagementWorktreeRestoreError,
  type ThreadManagementSendInput,
} from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  type EmptyRunCommand,
  endedRunTrigger,
  layerWatcher,
  makeHandler,
  providerQuotaReply,
  RETRY_NOTICE,
  RETRY_SEND_FAILED_REASON,
  retryMessageId,
  TWICE_EMPTY_REASON,
  webhookRunOrigin,
} from "./webhookEmptyRunRetry.ts";

const layer = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

const TASK = ScheduledTaskId.make("scheduled-task:hook");
const PROJECT = ProjectId.make("project-webhook");
const INSTANCE = ProviderInstanceId.make("claude");
const webhookMessageId = (deliveryId: string) =>
  MessageId.make(`scheduled-task-message:${TASK}:webhook:${deliveryId}`);

type ExtraItem =
  | { readonly type: "workspace_preparation" }
  | { readonly type: "command_execution"; readonly input: string }
  | { readonly type: "file_change" }
  | { readonly type: "web_search" }
  | { readonly type: "dynamic_tool" }
  | { readonly type: "run_interrupt_request" }
  | { readonly type: "steered_message" };

type SendError = "archived" | "deleted" | "workspace";

interface RunSpec {
  readonly threadId: ThreadId;
  readonly runId: string;
  readonly ordinal: number;
  readonly messageId: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly status?: OrchestrationV2Run["status"];
  readonly reply?: string;
  readonly items?: ReadonlyArray<ExtraItem>;
  readonly actingAccountId?: string;
}

const makeWorld = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  let eventCount = 0;
  const apply = (event: Omit<Parameters<typeof store.apply>[0], "id">) =>
    store.apply({ ...event, id: EventId.make(`event:${++eventCount}`) } as Parameters<
      typeof store.apply
    >[0]);

  const putThread = (
    threadId: ThreadId,
    overrides: Partial<Pick<OrchestrationV2AppThread, "archivedAt">> = {},
  ) =>
    apply({
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        id: threadId,
        projectId: PROJECT,
        title: "Review PRs",
        providerInstanceId: INSTANCE,
        modelSelection: { instanceId: INSTANCE, model: "claude-opus" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "server",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
        ...overrides,
      } satisfies OrchestrationV2AppThread,
    });

  const putRun = Effect.fnUntraced(function* (spec: RunSpec) {
    const runId = RunId.make(spec.runId);
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: spec.threadId,
      ordinal: spec.ordinal,
      providerInstanceId: INSTANCE,
      modelSelection: { instanceId: INSTANCE, model: "claude-opus" },
      providerThreadId: null,
      userMessageId: spec.messageId,
      rootNodeId: null,
      activeAttemptId: null,
      status: spec.status ?? "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
      ...(spec.scheduledTaskId === undefined ? {} : { unattended: true }),
      ...(spec.actingAccountId === undefined ? {} : { actingAccountId: spec.actingAccountId }),
    };
    yield* apply({
      type: "message.updated",
      threadId: spec.threadId,
      runId,
      occurredAt: now,
      payload: {
        id: spec.messageId,
        threadId: spec.threadId,
        runId,
        nodeId: null,
        role: "user",
        text: "Review this PR: https://github.com/org/repo/pull/45",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "server",
        createdAt: now,
        updatedAt: now,
        ...(spec.scheduledTaskId === undefined ? {} : { scheduledTaskId: spec.scheduledTaskId }),
      },
    });
    yield* apply({
      type: "run.updated",
      threadId: spec.threadId,
      runId,
      occurredAt: now,
      payload: run,
    });
    let ordinal = spec.ordinal * 100;
    const base = (key: string) => ({
      id: TurnItemId.make(`turn-item:${spec.runId}:${key}`),
      threadId: spec.threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ordinal++,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const items: Array<OrchestrationV2TurnItem> = [
      {
        ...base("user"),
        type: "user_message",
        messageId: spec.messageId,
        inputIntent: "turn_start",
        text: "Review this PR",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
      { ...base("reasoning"), type: "reasoning", text: "", streaming: false },
    ];
    for (const [index, extra] of (spec.items ?? []).entries()) {
      const key = `extra-${index}`;
      switch (extra.type) {
        case "workspace_preparation":
          items.push({
            ...base(`provider:claude:native-item:workspace-preparation:${spec.runId}`),
            type: "command_execution",
            title: "Preparing workspace",
            input: "Preparing workspace",
          });
          break;
        case "command_execution":
          items.push({ ...base(key), type: "command_execution", input: extra.input });
          break;
        case "file_change":
          items.push({ ...base(key), type: "file_change", fileName: "src/index.ts" });
          break;
        case "web_search":
          items.push({ ...base(key), type: "web_search" });
          break;
        case "dynamic_tool":
          items.push({ ...base(key), type: "dynamic_tool", toolName: "github.read", input: {} });
          break;
        case "steered_message":
          items.push({
            ...base(key),
            type: "user_message",
            messageId: MessageId.make("message:steered"),
            inputIntent: "steer",
            text: "Leave this one, I'll handle it.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          });
          break;
        case "run_interrupt_request":
          items.push({ ...base(key), type: "run_interrupt_request", message: "Stop" });
          break;
      }
    }
    if (spec.reply !== undefined) {
      items.push({
        ...base("reply"),
        type: "assistant_message",
        messageId: MessageId.make(`assistant:${spec.runId}`),
        text: spec.reply,
        streaming: false,
      });
    }
    for (const item of items) {
      yield* apply({
        type: "turn-item.updated",
        threadId: spec.threadId,
        runId,
        occurredAt: now,
        payload: item,
      });
    }
    return run;
  });

  const putTask = (lastDeliveryId: string) => sql`
    INSERT INTO scheduled_tasks (
      task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
      model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
      created_at, updated_at, last_run_at, last_run_status, run_count,
      last_run_webhook_delivery_id
    ) VALUES (
      ${TASK}, 'Review PRs', 'Review this PR', 1, '{"type":"webhook"}', ${PROJECT},
      '{"type":"root"}', '{"instanceId":"claude","model":"claude-opus"}', 'full-access',
      'default', 'user', 'web', ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)},
      ${DateTime.formatIso(now)}, 'succeeded', 3, ${lastDeliveryId}
    )
  `;
  const readTask = sql<{
    readonly last_run_status: string;
    readonly last_run_error: string | null;
  }>`
    SELECT last_run_status, last_run_error FROM scheduled_tasks WHERE task_id = ${TASK}
  `.pipe(Effect.map((rows) => rows[0]));

  const notes: Array<EmptyRunCommand> = [];
  const sends: Array<ThreadManagementSendInput> = [];
  let tasksChanged = 0;
  const sendError = (kind: SendError, input: ThreadManagementSendInput) => {
    switch (kind) {
      case "archived":
        return new ThreadManagementThreadArchivedError({ threadId: input.threadId });
      case "deleted":
        return new ThreadManagementThreadNotFoundError({
          projectId: input.projectId,
          threadId: input.threadId,
        });
      case "workspace":
        return new ThreadManagementWorktreeRestoreError({
          threadId: input.threadId,
          cause: new Error("disk full"),
        });
    }
  };
  const makeHandle = (
    options: { readonly groupTask?: boolean; readonly sendFails?: SendError } = {},
  ) =>
    makeHandler({
      projections: store,
      dispatch: (command) => Effect.sync(() => notes.push(command)),
      send: (input) =>
        options.sendFails === undefined
          ? Effect.sync(() => sends.push(input))
          : Effect.fail(sendError(options.sendFails, input)),
      isGroupTask: () => Effect.succeed(options.groupTask === true),
      notifyTasksChanged: Effect.sync(() => {
        tasksChanged++;
      }),
    });
  return {
    putThread,
    putRun,
    putTask,
    readTask,
    notes,
    sends,
    tasksChanged: () => tasksChanged,
    makeHandle,
  };
});

/** What the orchestrator records once the retry is sent: its message on a new run. */
const retryLanded = (
  world: Effect.Success<typeof makeWorld>,
  threadId: ThreadId,
  deliveryId: string,
  overrides: Partial<RunSpec> = {},
) =>
  world.putRun({
    threadId,
    runId: `run:${deliveryId}:retry`,
    ordinal: 2,
    messageId: retryMessageId(webhookMessageId(deliveryId)),
    scheduledTaskId: TASK,
    status: "running",
    ...overrides,
  });

describe("fwai: a webhook run that ends without doing anything", () => {
  it.effect("is sent again once with the same prompt, account and fixed ids", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const threadId = ThreadId.make("thread:hook-1");
      yield* world.putThread(threadId);
      yield* world.putTask("delivery-1");
      yield* world.putRun({
        threadId,
        runId: "run:1",
        ordinal: 1,
        messageId: webhookMessageId("delivery-1"),
        scheduledTaskId: TASK,
        reply: "已退款。",
        items: [{ type: "workspace_preparation" }],
        actingAccountId: "account-bob",
      });
      const handle = world.makeHandle();

      assert.isTrue(yield* handle(threadId, RunId.make("run:1")));

      assert.deepEqual(
        world.notes.map((note) => [note.outcome, note.runId, note.message, note.commandId]),
        [["retrying", "run:1", RETRY_NOTICE, "fwai:webhook-empty-run:retrying:run:1"]],
      );
      assert.lengthOf(world.sends, 1);
      const [send] = world.sends;
      assert.equal(send?.threadId, threadId);
      assert.equal(send?.text, "Review this PR: https://github.com/org/repo/pull/45");
      assert.equal(send?.mode, "queue");
      assert.equal(send?.scheduledTaskId, TASK);
      assert.equal(send?.actingAccountId, "account-bob");
      assert.equal(send?.unattended, true);
      assert.isUndefined(send?.modelSelection);
      assert.equal(send?.messageId, retryMessageId(webhookMessageId("delivery-1")));
      assert.equal(send?.commandId, `fwai:webhook-empty-retry:${webhookMessageId("delivery-1")}`);

      // The retry did its work: nothing more happens and nobody is told.
      yield* retryLanded(world, threadId, "delivery-1", {
        status: "completed",
        items: [{ type: "command_execution", input: "gh pr view 45" }],
        reply: "Reviewed.",
      });
      assert.isFalse(yield* handle(threadId, RunId.make("run:delivery-1:retry")));
      assert.lengthOf(world.sends, 1);
      assert.lengthOf(world.notes, 1);
      assert.equal((yield* world.readTask)?.last_run_status, "succeeded");
      assert.equal(world.tasksChanged(), 0);
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("fails the thread and the task once when the retry also does nothing", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const threadId = ThreadId.make("thread:hook-2");
      yield* world.putThread(threadId);
      yield* world.putTask("delivery-2");
      yield* world.putRun({
        threadId,
        runId: "run:2",
        ordinal: 1,
        messageId: webhookMessageId("delivery-2"),
        scheduledTaskId: TASK,
        reply: "有用信息。",
      });
      const handle = world.makeHandle();
      assert.isTrue(yield* handle(threadId, RunId.make("run:2")));
      yield* retryLanded(world, threadId, "delivery-2", { status: "completed", reply: "已退款。" });

      assert.isTrue(yield* handle(threadId, RunId.make("run:delivery-2:retry")));

      assert.lengthOf(world.sends, 1);
      assert.deepEqual(
        world.notes.map((note) => [note.outcome, note.runId, note.message]),
        [
          ["retrying", "run:2", RETRY_NOTICE],
          ["failed", "run:delivery-2:retry", TWICE_EMPTY_REASON],
        ],
      );
      assert.deepEqual(yield* world.readTask, {
        last_run_status: "failed",
        last_run_error: TWICE_EMPTY_REASON,
      });
      assert.equal(world.tasksChanged(), 1);
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect.each([
    { name: "a command", items: [{ type: "command_execution", input: "git status" }] },
    { name: "an MCP tool", items: [{ type: "dynamic_tool" }] },
  ] satisfies ReadonlyArray<{ name: string; items: ReadonlyArray<ExtraItem> }>)(
    "leaves a run that used $name alone",
    ({ items }) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const threadId = ThreadId.make("thread:tools");
        yield* world.putThread(threadId);
        yield* world.putRun({
          threadId,
          runId: "run:tools",
          ordinal: 1,
          messageId: webhookMessageId("delivery-tools"),
          scheduledTaskId: TASK,
          reply: "Done.",
          items: [{ type: "workspace_preparation" }, ...items],
        });
        assert.isFalse(yield* world.makeHandle()(threadId, RunId.make("run:tools")));
        assert.lengthOf(world.sends, 0);
        assert.lengthOf(world.notes, 0);
      }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("fails a usage-limit reply at once, with the notice as the reason", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const threadId = ThreadId.make("thread:quota");
      const notice = "You have reached your session usage limit. Your limit resets at 3pm.";
      yield* world.putThread(threadId);
      yield* world.putTask("delivery-quota");
      yield* world.putRun({
        threadId,
        runId: "run:quota",
        ordinal: 1,
        messageId: webhookMessageId("delivery-quota"),
        scheduledTaskId: TASK,
        reply: notice,
      });

      assert.isTrue(yield* world.makeHandle()(threadId, RunId.make("run:quota")));

      assert.lengthOf(world.sends, 0);
      assert.deepEqual(
        world.notes.map((note) => [note.outcome, note.message]),
        [["failed", notice]],
      );
      assert.deepEqual(yield* world.readTask, {
        last_run_status: "failed",
        last_run_error: notice,
      });

      // A reply that only mentions a limit is an ordinary empty run.
      const other = ThreadId.make("thread:limit-text");
      yield* world.putThread(other);
      yield* world.putRun({
        threadId: other,
        runId: "run:limit-text",
        ordinal: 1,
        messageId: webhookMessageId("delivery-limit-text"),
        scheduledTaskId: TASK,
        reply: "改 IMPORTANT: Read files and run commands only when the usage limit allows.",
      });
      assert.isTrue(yield* world.makeHandle()(other, RunId.make("run:limit-text")));
      assert.deepEqual(
        world.sends.map((send) => send.threadId),
        [other],
      );
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("fails the run when its prompt cannot be sent again", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const threadId = ThreadId.make("thread:send-fails");
      yield* world.putThread(threadId);
      yield* world.putTask("delivery-send-fails");
      yield* world.putRun({
        threadId,
        runId: "run:send-fails",
        ordinal: 1,
        messageId: webhookMessageId("delivery-send-fails"),
        scheduledTaskId: TASK,
        reply: "已退款。",
      });

      assert.isTrue(
        yield* world.makeHandle({ sendFails: "workspace" })(threadId, RunId.make("run:send-fails")),
      );

      assert.deepEqual(
        world.notes.map((note) => [note.outcome, note.message]),
        [["failed", RETRY_SEND_FAILED_REASON]],
      );
      assert.equal((yield* world.readTask)?.last_run_error, RETRY_SEND_FAILED_REASON);
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect.each(["archived", "deleted"] as const)(
    "does nothing when the thread is %s just before the send",
    (kind) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const threadId = ThreadId.make("thread:gone");
        yield* world.putThread(threadId);
        yield* world.putTask("delivery-gone");
        yield* world.putRun({
          threadId,
          runId: "run:gone",
          ordinal: 1,
          messageId: webhookMessageId("delivery-gone"),
          scheduledTaskId: TASK,
          reply: "已退款。",
        });

        assert.isFalse(
          yield* world.makeHandle({ sendFails: kind })(threadId, RunId.make("run:gone")),
        );

        assert.lengthOf(world.notes, 0);
        assert.deepEqual(yield* world.readTask, {
          last_run_status: "succeeded",
          last_run_error: null,
        });
        assert.equal(world.tasksChanged(), 0);
      }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("leaves timed and manual runs of a task alone", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      for (const trigger of ["scheduled", "manual"]) {
        const threadId = ThreadId.make(`thread:${trigger}`);
        yield* world.putThread(threadId);
        const run = yield* world.putRun({
          threadId,
          runId: `run:${trigger}`,
          ordinal: 1,
          messageId: MessageId.make(`scheduled-task-message:${TASK}:1767000000000:${trigger}`),
          scheduledTaskId: TASK,
          reply: "Nothing to report.",
        });
        assert.isNull(
          endedRunTrigger({
            id: EventId.make(`event:${trigger}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: run.requestedAt,
            payload: run,
          }),
        );
        assert.isFalse(yield* world.makeHandle()(threadId, run.id));
      }
      assert.lengthOf(world.sends, 0);
      assert.lengthOf(world.notes, 0);
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("sends no second retry when the end is replayed or the server restarts", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const threadId = ThreadId.make("thread:replay");
      yield* world.putThread(threadId);
      yield* world.putRun({
        threadId,
        runId: "run:replay",
        ordinal: 1,
        messageId: webhookMessageId("delivery-replay"),
        scheduledTaskId: TASK,
        reply: "已退款。",
      });
      const runId = RunId.make("run:replay");
      // Two checks before the retry lands send one command: its receipt answers the second.
      yield* world.makeHandle()(threadId, runId);
      yield* world.makeHandle()(threadId, runId);
      assert.lengthOf(new Set(world.sends.map((send) => `${send.commandId}|${send.messageId}`)), 1);
      assert.lengthOf(new Set(world.notes.map((note) => note.commandId)), 1);

      yield* retryLanded(world, threadId, "delivery-replay");
      const sendsBefore = world.sends.length;
      assert.isFalse(yield* world.makeHandle()(threadId, runId));
      assert.lengthOf(world.sends, sendsBefore);
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect.each([
    { name: "a new message in the thread", case: "message" },
    { name: "a message steered into the run", case: "steer" },
    { name: "a stop", case: "stop" },
    { name: "an archived thread", case: "archive" },
    { name: "a group chat task", case: "group" },
  ] as const)("does not retry after $name", ({ case: kind }) =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const threadId = ThreadId.make("thread:user");
      yield* world.putThread(
        threadId,
        kind === "archive" ? { archivedAt: DateTime.nowUnsafe() } : {},
      );
      yield* world.putRun({
        threadId,
        runId: "run:user",
        ordinal: 1,
        messageId: webhookMessageId("delivery-user"),
        scheduledTaskId: TASK,
        reply: "有用信息。",
        items:
          kind === "stop"
            ? [{ type: "run_interrupt_request" }]
            : kind === "steer"
              ? [{ type: "steered_message" }]
              : [],
      });
      if (kind === "message") {
        yield* world.putRun({
          threadId,
          runId: "run:typed",
          ordinal: 2,
          messageId: MessageId.make("message:typed"),
          status: "running",
        });
      }
      const handle = world.makeHandle({ groupTask: kind === "group" });
      assert.isFalse(yield* handle(threadId, RunId.make("run:user")));
      assert.lengthOf(world.sends, 0);
      assert.lengthOf(world.notes, 0);
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("does not retry a run that was stopped or failed", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      for (const status of ["interrupted", "failed", "cancelled"] as const) {
        const threadId = ThreadId.make(`thread:${status}`);
        yield* world.putThread(threadId);
        yield* world.putRun({
          threadId,
          runId: `run:${status}`,
          ordinal: 1,
          messageId: webhookMessageId(`delivery-${status}`),
          scheduledTaskId: TASK,
          status,
        });
        assert.isFalse(yield* world.makeHandle()(threadId, RunId.make(`run:${status}`)));
      }
      assert.lengthOf(world.sends, 0);
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );
});

describe("fwai: the empty webhook run watcher", () => {
  it.effect("retries the earliest of a task's deliveries when it ends last", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const sent = yield* Queue.unbounded<ThreadManagementSendInput>();
      const noted = yield* Queue.unbounded<string>();
      const engine = {
        streamDomainEvents: Stream.fromQueue(events),
        dispatch: (command: EmptyRunCommand) =>
          Queue.offer(noted, `${command.outcome}:${command.runId}`),
      } as unknown as Orchestrator.OrchestratorV2["Service"];
      const threadManagement = {
        sendToThread: (input: ThreadManagementSendInput) => Queue.offer(sent, input),
      } as unknown as ThreadManagementService["Service"];
      yield* Layer.build(
        layerWatcher.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Orchestrator.OrchestratorV2, engine),
              Layer.succeed(ThreadManagementService, threadManagement),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, store),
            ),
          ),
        ),
      );
      // The task's own outcome watch has moved on to its latest delivery, the third.
      yield* world.putTask("delivery-c");
      const ended: Array<OrchestrationV2Run> = [];
      for (const [delivery, items] of [
        ["delivery-a", []],
        ["delivery-b", [{ type: "file_change" }]],
        ["delivery-c", [{ type: "dynamic_tool" }]],
      ] as const) {
        const threadId = ThreadId.make(`thread:${delivery}`);
        yield* world.putThread(threadId);
        ended.push(
          yield* world.putRun({
            threadId,
            runId: `run:${delivery}`,
            ordinal: 1,
            messageId: webhookMessageId(delivery),
            scheduledTaskId: TASK,
            reply: delivery === "delivery-a" ? "已退款。" : "Done.",
            items,
          }),
        );
      }
      const [first, second, third] = ended;
      for (const run of [second!, third!, first!, first!]) {
        yield* Queue.offer(events, {
          id: EventId.make(`event:end:${run.id}`),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: run.requestedAt,
          payload: run,
        });
      }

      const send = yield* Queue.take(sent);
      assert.equal(send.threadId, "thread:delivery-a");
      assert.equal(send.messageId, retryMessageId(webhookMessageId("delivery-a")));
      assert.equal(yield* Queue.take(noted), "retrying:run:delivery-a");
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layer))),
  );
});

describe("fwai: what counts as a webhook run and a usage-limit notice", () => {
  it("reads the task and delivery from the message id, and the retry's back to its first", () => {
    const first = webhookMessageId("abc:123");
    assert.deepEqual(webhookRunOrigin({ id: first, scheduledTaskId: TASK }), {
      taskId: TASK,
      deliveryId: "abc:123",
      firstMessageId: first,
      attempt: "first",
    });
    assert.deepEqual(webhookRunOrigin({ id: retryMessageId(first), scheduledTaskId: TASK }), {
      taskId: TASK,
      deliveryId: "abc:123",
      firstMessageId: first,
      attempt: "retry",
    });
    assert.isNull(webhookRunOrigin({ id: first }));
    assert.isNull(webhookRunOrigin({ id: MessageId.make("message:typed"), scheduledTaskId: TASK }));
  });

  it("matches only a reply that is all usage-limit notice", () => {
    for (const notice of [
      "You have reached your session usage limit. Your limit will reset at 3pm.",
      "You've hit your limit · resets 3pm (Asia/Shanghai)",
      "Claude AI usage limit reached|1767000000",
      "5-hour limit reached ∙ resets 3pm",
      "Weekly limit reached · resets Mon 9am",
      "You've hit your usage limit. Upgrade to Pro or try again at 3:00 PM.",
    ]) {
      assert.equal(providerQuotaReply(`  ${notice}\n`), notice);
    }
    for (const text of [
      "改 IMPORTANT: Read files and run commands only when the usage limit allows.",
      "The rate limit was raised to 100 requests.",
      "You have reached your limit of 5 open reviews, so I skipped this PR.",
      "You've hit your daily limit on GitHub API calls; try again later.",
      "Usage limit reached. The PR only touches refunds.",
      "Usage limit reached. I'll retry the failing test once the fixture lands.",
      "Usage limit reached. Retry the failing test once the fixture lands.",
      "You've hit your limit · resets 3pm. Then I'll review the PR.",
      "",
    ]) {
      assert.isNull(providerQuotaReply(text));
    }
  });
});
