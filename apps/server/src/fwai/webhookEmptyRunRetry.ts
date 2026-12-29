// fwai: a webhook run that completes without doing anything is sent again once, in the
// same thread. A second empty run, or a reply that is only the provider's usage-limit notice,
// fails the run (the thread's usual failure push) and the task, when it was its latest run.
import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ChatBotScheduleHook from "../chatBot/ChatBotScheduleHook.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";

const TASK_MESSAGE_PREFIX = "scheduled-task-message:";
const RETRY_SUFFIX = ":fwai-empty-retry";
/** Recent runs read to tell whether anything else happened in the thread after the empty one. */
const LATER_RUN_WINDOW = 20;
const SEEN_LIMIT = 10_000;

export const RETRY_NOTICE =
  "This run ended without doing anything, so its prompt was sent once more.";
export const TWICE_EMPTY_REASON = "Both attempts ended without doing anything.";
export const RETRY_SEND_FAILED_REASON =
  "This run ended without doing anything, and its prompt could not be sent again.";

export type EmptyRunCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "scheduled_task.empty-run" }
>;

export interface WebhookRunOrigin {
  readonly taskId: ScheduledTaskId;
  readonly deliveryId: string;
  /** The message of the delivery's first run; a retry derives its ids from it. */
  readonly firstMessageId: MessageId;
  readonly attempt: "first" | "retry";
}

/** The retry's message id, fixed by the delivery's first message so it is sent at most once. */
export const retryMessageId = (firstMessageId: MessageId) =>
  MessageId.make(`${firstMessageId}${RETRY_SUFFIX}`);

/**
 * The webhook delivery a run's message carries: ScheduledTaskService names a webhook run's message
 * `scheduled-task-message:<taskId>:webhook:<deliveryId>`. Timed and manual runs have none.
 */
export const webhookRunOrigin = (message: {
  readonly id: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
}): WebhookRunOrigin | null => {
  if (message.scheduledTaskId === undefined) return null;
  const retry = message.id.endsWith(RETRY_SUFFIX);
  const firstMessageId = MessageId.make(
    retry ? message.id.slice(0, -RETRY_SUFFIX.length) : message.id,
  );
  const prefix = `${TASK_MESSAGE_PREFIX}${message.scheduledTaskId}:webhook:`;
  if (!firstMessageId.startsWith(prefix) || firstMessageId.length === prefix.length) return null;
  return {
    taskId: message.scheduledTaskId,
    deliveryId: firstMessageId.slice(prefix.length),
    firstMessageId,
    attempt: retry ? "retry" : "first",
  };
};

/** A run that ended as completed and whose message may be a webhook delivery's. */
export const endedRunTrigger = (event: OrchestrationV2DomainEvent): OrchestrationV2Run | null =>
  event.type === "run.updated" &&
  event.payload.status === "completed" &&
  event.payload.userMessageId.startsWith(TASK_MESSAGE_PREFIX) &&
  event.payload.userMessageId.includes(":webhook:") &&
  event.payload.botDeliveryId === undefined &&
  event.payload.originBotDeliveryId === undefined
    ? event.payload
    : null;

/** Whether an item is something the model did; a new item type must be placed here. */
const ITEM_KINDS = {
  user_message: "none",
  assistant_message: "none",
  reasoning: "none",
  checkpoint: "none",
  system_notice: "none",
  notification: "none",
  compaction: "none",
  error: "none",
  run_interrupt_request: "none",
  run_interrupt_result: "none",
  handoff: "none",
  proposed_plan: "action",
  todo_list: "action",
  user_input_request: "action",
  approval_request: "action",
  file_change: "action",
  command_execution: "action",
  file_search: "action",
  web_search: "action",
  dynamic_tool: "action",
  subagent: "action",
  thread_created: "action",
  fork: "action",
  secret_request: "action",
  link_request: "action",
  feedback_request: "action",
  handoff_request: "action",
} as const satisfies Record<OrchestrationV2TurnItem["type"], "none" | "action">;
const ACTION_TYPES = Object.entries(ITEM_KINDS).flatMap(([type, kind]) =>
  kind === "action" ? [type as OrchestrationV2TurnItem["type"]] : [],
);
/** The items an empty run is judged by, besides its actions. */
const READ_TYPES = ["assistant_message", "user_message", "run_interrupt_request"] as const;

// Orchestrator records preparing the workspace as a command of the run; the model ran nothing.
const isWorkspacePreparation = (item: OrchestrationV2TurnItem) =>
  item.type === "command_execution" &&
  item.input === "Preparing workspace" &&
  item.id.includes("workspace-preparation");

/** No tool of any kind ran: no command, file change, search, MCP or dynamic tool, subtask. */
const isEmptyRun = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.every((item) => ITEM_KINDS[item.type] === "none" || isWorkspacePreparation(item));

const replyText = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items
    .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []))
    .join("\n")
    .trim();

const LIMIT_PERIOD = "(?:(?:session|daily|weekly|monthly|5-hour) )?";
/** How a provider's usage-limit notice starts. */
const QUOTA_NOTICE_HEADS = [
  new RegExp(`^you(?:'|’)?ve (?:hit|reached) your ${LIMIT_PERIOD}(?:usage )?limit`, "iu"),
  new RegExp(`^you have (?:hit|reached) your ${LIMIT_PERIOD}(?:usage )?limit`, "iu"),
  /^claude (?:ai )?usage limit reached/iu,
  new RegExp(`^(?:(?:opus|sonnet) )?${LIMIT_PERIOD}(?:usage )?limit reached`, "iu"),
];
// One short clause, no second sentence: a period only inside a time ("3.30pm").
const CLAUSE_REST = String.raw`(?:[^.!?\n]|\.(?=\S)){0,80}[.!]?`;
const RESET_CLAUSE = String.raw`(?:please |you can |your (?:usage )?limit (?:will )?)?(?:(?:resets?|upgrade)\b${CLAUSE_REST}|(?:try again|retry)(?:\s+(?:later|after|at|in)\b${CLAUSE_REST}|[.!]?))`;
const SEPARATOR = /[.!·∙•|—–:-]/u.source;
/** After the head: nothing, or a separator and when it resets or what to do about it. */
const QUOTA_NOTICE_TAIL = new RegExp(
  String.raw`^(?:\s*${SEPARATOR}\s*(?:\d+|${RESET_CLAUSE})?)?$`,
  "iu",
);
const QUOTA_NOTICE_MAX_LENGTH = 200;

/**
 * The reply when all of it is a provider's usage-limit notice, else null. A reply that only
 * mentions a limit is ordinary text.
 */
export const providerQuotaReply = (text: string): string | null => {
  const reply = text.trim();
  if (reply.length === 0 || reply.length > QUOTA_NOTICE_MAX_LENGTH) return null;
  for (const head of QUOTA_NOTICE_HEADS) {
    const match = head.exec(reply);
    if (match !== null && QUOTA_NOTICE_TAIL.test(reply.slice(match[0].length))) return reply;
  }
  return null;
};

type EmptyRunDecision =
  | { readonly _tag: "Retry" }
  | { readonly _tag: "Fail"; readonly reason: string }
  | { readonly _tag: "Skip" };

/** What to do about a webhook run that just completed. */
const decideEndedRun = (input: {
  readonly run: Pick<OrchestrationV2Run, "status" | "userMessageId">;
  readonly origin: WebhookRunOrigin;
  readonly thread: Pick<OrchestrationV2ThreadShell, "archivedAt" | "deletedAt">;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  /** The task each run after this one in the thread came from; undefined when no task's. */
  readonly laterRunTasks: ReadonlyArray<ScheduledTaskId | undefined>;
  readonly retrySent: boolean;
}): EmptyRunDecision => {
  const skip = { _tag: "Skip" } as const;
  if (input.run.status !== "completed") return skip;
  if (input.thread.archivedAt !== null || input.thread.deletedAt !== null) return skip;
  // The user stopped it, or wrote in the thread since: what comes next is theirs.
  if (
    input.items.some(
      (item) =>
        item.type === "run_interrupt_request" ||
        (item.type === "user_message" && item.messageId !== input.run.userMessageId),
    )
  )
    return skip;
  if (input.laterRunTasks.some((taskId) => taskId !== input.origin.taskId)) return skip;
  if (!isEmptyRun(input.items)) return skip;
  const quota = providerQuotaReply(replyText(input.items));
  if (quota !== null) return { _tag: "Fail", reason: quota };
  if (input.origin.attempt === "retry") return { _tag: "Fail", reason: TWICE_EMPTY_REASON };
  return input.retrySent ? skip : { _tag: "Retry" };
};

export interface EmptyRunRetryDeps {
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadShell" | "getThreadRecords"
  >;
  readonly dispatch: (
    command: EmptyRunCommand,
  ) => Effect.Effect<unknown, Orchestrator.OrchestratorV2Error>;
  readonly send: (
    input: ThreadManagement.ThreadManagementSendInput,
  ) => Effect.Effect<
    unknown,
    ThreadManagement.ThreadManagementError | Orchestrator.OrchestratorV2Error
  >;
  /** A group chat's task goes to the relay, never to the thread; it is left alone. */
  readonly isGroupTask: (taskId: ScheduledTaskId) => Effect.Effect<boolean>;
  /** Tells the task list a task's state changed. */
  readonly notifyTasksChanged: Effect.Effect<void>;
}

/** Handles one completed run; true when it retried or failed it. */
export const makeHandler = (deps: EmptyRunRetryDeps) =>
  Effect.fn("WebhookEmptyRunRetry.handle")(
    function* (threadId: ThreadId, runId: OrchestrationV2Run["id"]) {
      const sql = yield* SqlClient.SqlClient;
      const thread = yield* deps.projections.getThreadShell(threadId);
      if (thread === null) return false;
      const {
        runs: [run],
      } = yield* deps.projections.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      if (run === undefined || run.status !== "completed") return false;
      const firstRead = yield* deps.projections.getThreadRecords(threadId, ["messages"], {
        messageIds: [run.userMessageId],
      });
      const message = firstRead.messages.find((candidate) => candidate.id === run.userMessageId);
      const origin = message === undefined ? null : webhookRunOrigin(message);
      if (message === undefined || origin === null) return false;
      if (yield* deps.isGroupTask(origin.taskId)) return false;
      const retryId = retryMessageId(origin.firstMessageId);
      // Actions first: most runs did something, and that settles it.
      const { turnItems: actions } = yield* deps.projections.getThreadRecords(
        threadId,
        ["turnItems"],
        { turnItemRunId: run.id, turnItemTypes: ACTION_TYPES },
      );
      if (!isEmptyRun(actions.filter((item) => item.runId === run.id))) return false;
      const { turnItems } = yield* deps.projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: run.id,
        turnItemTypes: READ_TYPES,
      });
      const { runs: recent } = yield* deps.projections.getThreadRecords(threadId, ["runs"], {
        latestRunLimit: LATER_RUN_WINDOW,
      });
      const later = recent.filter((candidate) => candidate.ordinal > run.ordinal);
      const { messages } = yield* deps.projections.getThreadRecords(threadId, ["messages"], {
        messageIds: [retryId, ...later.map((candidate) => candidate.userMessageId)],
      });
      const taskOf = new Map(
        messages.map((candidate) => [candidate.id, candidate.scheduledTaskId]),
      );
      const decision = decideEndedRun({
        run,
        origin,
        thread,
        items: turnItems.filter((item) => item.runId === run.id),
        laterRunTasks: later.map((candidate) => taskOf.get(candidate.userMessageId)),
        retrySent: taskOf.has(retryId),
      });
      if (decision._tag === "Skip") return false;

      const note = (outcome: EmptyRunCommand["outcome"], text: string) =>
        deps
          .dispatch({
            type: "scheduled_task.empty-run",
            commandId: CommandId.make(`fwai:webhook-empty-run:${outcome}:${run.id}`),
            threadId,
            runId: run.id,
            outcome,
            message: text,
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("webhook empty run note failed", { threadId, runId, cause }).pipe(
                Effect.as(false),
              ),
            ),
          );

      const fail = Effect.fnUntraced(function* (reason: string) {
        yield* note("failed", reason);
        // Only while this delivery is still the task's latest run.
        const updated = yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed', last_run_error = ${reason}, last_run_queued = 0
          WHERE task_id = ${origin.taskId}
            AND last_run_webhook_delivery_id = ${origin.deliveryId}
            AND last_run_status = 'succeeded'
          RETURNING task_id
        `;
        if (updated.length > 0) yield* deps.notifyTasksChanged;
        yield* Effect.logInfo("webhook run ended without doing anything; failed it", {
          threadId,
          runId,
          taskId: origin.taskId,
        });
        return true;
      });

      if (decision._tag === "Fail") return yield* fail(decision.reason);

      // Sent before the note: a stop between the two leaves a retry without its note, not a note
      // without its retry.
      const sent = yield* deps
        .send({
          projectId: thread.projectId,
          commandId: CommandId.make(`fwai:webhook-empty-retry:${origin.firstMessageId}`),
          threadId,
          messageId: retryId,
          scheduledTaskId: origin.taskId,
          text: message.text,
          attachments: message.attachments,
          mode: "queue",
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(run.actingAccountId === undefined ? {} : { actingAccountId: run.actingAccountId }),
          ...(run.runtimeModeCeiling === undefined
            ? {}
            : { runtimeModeCeiling: run.runtimeModeCeiling }),
          ...(run.unattended === undefined ? {} : { unattended: run.unattended }),
        })
        .pipe(
          Effect.as("sent" as const),
          // Archived or deleted since the check: like an archived thread, it is left alone.
          Effect.catchTags({
            ThreadManagementThreadArchivedError: () => Effect.succeed("gone" as const),
            ThreadManagementThreadNotFoundError: () => Effect.succeed("gone" as const),
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("webhook empty run retry failed", { threadId, runId, cause }).pipe(
              Effect.as("failed" as const),
            ),
          ),
        );
      if (sent === "gone") return false;
      if (sent === "failed") return yield* fail(RETRY_SEND_FAILED_REASON);
      yield* note("retrying", RETRY_NOTICE);
      yield* Effect.logInfo("webhook run ended without doing anything; sent it again", {
        threadId,
        runId,
        taskId: origin.taskId,
      });
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("webhook empty run check failed", { cause }).pipe(Effect.as(false)),
    ),
  );

/** Watches webhook runs end; pushed by the orchestrator's events, never polled. */
export const layerWatcher = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadManagement = yield* ThreadManagement.ThreadManagementService;
    const hook = yield* Effect.serviceOption(ChatBotScheduleHook.ChatBotScheduleHook);
    const handle = makeHandler({
      projections,
      dispatch: engine.dispatch,
      send: threadManagement.sendToThread,
      isGroupTask: (taskId) =>
        Option.isNone(hook)
          ? Effect.succeed(false)
          : hook.value.binding(taskId).pipe(Effect.map((binding) => binding !== undefined)),
      notifyTasksChanged: Option.isNone(hook) ? Effect.void : hook.value.notifyChanged,
    });
    // A run's later updates (its checkpoint) are not checked again. Forgetting is safe: the fixed
    // ids keep a run to one retry across replays and restarts.
    const seen = new Set<string>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        const run = endedRunTrigger(event);
        if (run === null || seen.has(run.id)) return Effect.void;
        if (seen.size >= SEEN_LIMIT) seen.clear();
        seen.add(run.id);
        return Effect.forkScoped(handle(run.threadId, run.id));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("webhook empty run event stream failed", { cause }),
        ),
      ),
    );
  }),
);
