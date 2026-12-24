import {
  ChatBotDeliveryId,
  CHAT_BOT_WEBHOOK_SCHEDULE,
  type ChatBot,
  type ChatBotSchedule,
  type OrchestratorMcpScheduledTask,
  OrchestratorMcpDeleteScheduledTaskInput,
  OrchestratorMcpListScheduledTasksInput,
  OrchestratorMcpSaveScheduledTaskInput,
  type RelayChatBotFireResponse,
  type RelayChatBotScheduleUpsertRequest,
  type ScheduledTask,
  ScheduledTaskId,
  type ScheduledTaskUpsertSchedule,
  ThreadId,
  scheduledTaskEffectiveSendMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isSameSchedule, nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import {
  type ChatBotTaskBinding,
  ChatBotScheduleHook,
  ChatBotScheduleRunError,
  GroupScheduleWrite,
  groupTaskShapeDenial,
} from "./ChatBotScheduleHook.ts";
import * as ChatBotService from "./ChatBotService.ts";
import { grantOfBot } from "./ChatBotGrants.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotWebhookEvents from "./chatBotWebhookEvents.ts";

// fwai: a group run's schedule tools come here, not to upstream's handlers: its tasks stay in the
// bot's thread, run as the member who made them, and only that member or the bot's owner changes
// them. The relay mirrors each one for the group and checks it again when it is due.

export class ChatBotScheduleError extends Schema.TaggedError<ChatBotScheduleError>()(
  "ChatBotScheduleError",
  { message: Schema.String },
) {}

/** The calling MCP request, as the group chat gate sees it. */
export interface GroupScheduleCaller {
  readonly originBotDeliveryId: string | undefined;
  readonly subagent: boolean;
  /** Scopes `clientRequestId`, like upstream's own idempotency keys. */
  readonly requestNamespace: string;
}

export class ChatBotSchedules extends Context.Service<
  ChatBotSchedules,
  {
    readonly save: (
      caller: GroupScheduleCaller,
      payload: unknown,
    ) => Effect.Effect<OrchestratorMcpScheduledTask, ChatBotScheduleError>;
    readonly list: (
      caller: GroupScheduleCaller,
      payload: unknown,
    ) => Effect.Effect<
      { readonly tasks: ReadonlyArray<OrchestratorMcpScheduledTask> },
      ChatBotScheduleError
    >;
    readonly remove: (
      caller: GroupScheduleCaller,
      payload: unknown,
    ) => Effect.Effect<
      { readonly scheduledTaskId: ScheduledTaskId; readonly deleted: boolean },
      ChatBotScheduleError
    >;
    /** Ids of every group task here, for the gate that keeps other accounts' agents off them. */
    readonly groupTaskIds: Effect.Effect<ReadonlySet<string>>;
  }
>()("t3/chatBot/ChatBotSchedules") {}

const fail = (message: string) => Effect.fail(new ChatBotScheduleError({ message }));

const NOT_CONFIRMED = "Not run: waiting for a group owner or admin to confirm it.";

const NOT_FOUND = (id: string) =>
  `Scheduled task ${id} is not one of this AI's group tasks that you may change. Use list_scheduled_tasks to see them.`;

const firstLine = (text: string | undefined) => {
  const line = text
    ?.split("\n")
    .find((candidate) => candidate.trim().length > 0)
    ?.trim();
  return line === undefined || line.length === 0 ? undefined : line.slice(0, 80);
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const describeInterval = (everyMs: number): string => {
  if (everyMs % 3_600_000 === 0) return `every ${everyMs / 3_600_000} h`;
  if (everyMs % 60_000 === 0) return `every ${everyMs / 60_000} min`;
  if (everyMs % 1_000 !== 0) return `every ${everyMs} ms`;
  const minutes = Math.floor(everyMs / 60_000);
  const seconds = (everyMs % 60_000) / 1_000;
  return minutes === 0 ? `every ${seconds} s` : `every ${minutes} min ${seconds} s`;
};

/**
 * How the group sees when a task runs; the relay shows it as is. Lossless: the relay tells a
 * changed schedule, which an admin confirms again, by this text alone.
 */
export const describeSchedule = (schedule: ScheduledTask["schedule"]): string => {
  switch (schedule.type) {
    case "interval":
      return describeInterval(schedule.everyMs);
    case "fixed_time": {
      const time = schedule.timeOfDay;
      const weekdays = [...new Set(schedule.weekdays ?? [])].toSorted((a, b) => a - b);
      const days =
        weekdays.length === 0 || weekdays.length === 7
          ? "daily"
          : weekdays.map((day) => WEEKDAYS[day] ?? String(day)).join(", ");
      return `${days} at ${time}`;
    }
    case "once":
      return `once at ${schedule.runAt}`;
    case "webhook":
      return CHAT_BOT_WEBHOOK_SCHEDULE;
  }
};

/** What the group's tools say of a task that waits for a group owner or admin. */
export const CHAT_BOT_SCHEDULE_PENDING_NOTE =
  "Saved, but it does not run until a group owner or admin confirms it in the group's scheduled tasks. Tell the group; do not ask your owner.";

/**
 * A group task as its tools show it; one waiting for confirmation has no next run. A new webhook
 * task's URL is in the answer the group's AI posts to the group, like upstream's on creation.
 */
export const chatBotScheduleSummary = (
  task: Pick<
    ScheduledTask,
    | "id"
    | "title"
    | "prompt"
    | "enabled"
    | "projectId"
    | "threadId"
    | "schedule"
    | "nextRunAt"
    | "lastRunStatus"
    | "webhook"
    | "blockedByPolicy"
    | "threadMode"
    | "sendMode"
  >,
  options: { readonly pending: boolean; readonly created?: boolean },
): OrchestratorMcpScheduledTask => ({
  scheduledTaskId: task.id,
  title: task.title,
  prompt: task.prompt,
  enabled: task.enabled,
  projectId: task.projectId,
  boundThreadId: task.threadId,
  freshSession: false,
  sendMode: scheduledTaskEffectiveSendMode(task),
  schedule: task.schedule,
  nextRunAt: options.pending ? null : task.nextRunAt,
  lastRunStatus: task.lastRunStatus,
  ...(options.created !== true || task.webhook?.url == null || task.blockedByPolicy !== undefined
    ? {}
    : { webhookUrl: task.webhook.url }),
  ...(task.webhook === undefined
    ? {}
    : { webhookSignature: task.webhook.hasSecret ? ("set" as const) : ("none" as const) }),
  ...(options.pending
    ? { blockedByPolicy: CHAT_BOT_SCHEDULE_PENDING_NOTE }
    : task.blockedByPolicy === undefined
      ? {}
      : { blockedByPolicy: task.blockedByPolicy }),
});

/** What the relay holds for a task: whole, as the admins who confirm it see it. */
const mirrorOf = (
  task: Pick<ScheduledTask, "title" | "schedule" | "prompt" | "enabled" | "nextRunAt">,
) => ({
  name: task.title,
  schedule: describeSchedule(task.schedule).slice(0, 200),
  prompt: task.prompt,
  enabled: task.enabled,
  nextAt: task.nextRunAt,
});

/**
 * Compared with what the relay last took, to see whether it needs telling again. Of the next run
 * only whether there is one: recurring ticks are not news, a spent one-time task is.
 */
const mirrorKey = (
  task: Pick<ScheduledTask, "title" | "schedule" | "prompt" | "enabled" | "nextRunAt">,
) =>
  [
    task.title,
    JSON.stringify(task.schedule),
    task.prompt,
    String(task.enabled),
    String(task.nextRunAt === null),
  ].join("\u0000");

const decode = <S extends Schema.Top>(schema: S) => {
  const decodeUnknown = Schema.decodeUnknownEffect(schema as never);
  return (payload: unknown) =>
    (decodeUnknown(payload) as Effect.Effect<S["Type"], Schema.SchemaError>).pipe(
      Effect.mapError(
        (error) => new ChatBotScheduleError({ message: `Invalid arguments: ${error.message}` }),
      ),
    );
};
const decodeSave = decode(OrchestratorMcpSaveScheduledTaskInput);
const decodeList = decode(OrchestratorMcpListScheduledTasksInput);
const decodeDelete = decode(OrchestratorMcpDeleteScheduledTaskInput);

const utf8 = (value: string) => new TextEncoder().encode(value);

const epochMillis = (iso: string) => {
  const parsed = DateTime.make(iso);
  return parsed._tag === "Some" ? DateTime.toEpochMillis(parsed.value) : Number.NaN;
};

/**
 * A one-time task that ran at or after its time, upstream's own rule for removing one. A run the
 * relay refused or skipped stays, so the owner sees why and can run it again.
 */
const spentOnce = (task: ScheduledTask) =>
  task.schedule.type === "once" &&
  task.lastRunStatus === "succeeded" &&
  task.nextRunAt === null &&
  task.lastRunAt !== null &&
  epochMillis(task.lastRunAt) >= epochMillis(task.schedule.runAt);

/** A schedule as ScheduledTaskService stores it: a webhook secret is never part of it. */
const normalized = (schedule: ScheduledTaskUpsertSchedule): ScheduledTask["schedule"] => {
  if (schedule.type === "webhook") {
    const { signature, ...rest } = schedule;
    if (signature == null) return { ...rest, signature: null };
    const { secret: _secret, secretRef: _secretRef, ...kept } = signature;
    return { ...rest, signature: kept };
  }
  if (schedule.type !== "once") return schedule as ScheduledTask["schedule"];
  const runAt = DateTime.make(schedule.runAt);
  return runAt._tag === "Some"
    ? { type: "once", runAt: DateTime.formatIso(DateTime.toUtc(runAt.value)) }
    : schedule;
};

/** Decoded intervals can overflow DateTime: such a schedule has no next run. */
const nextRun = (schedule: ScheduledTask["schedule"], now: DateTime.DateTime) => {
  try {
    const at = nextScheduledRunAt(schedule, now);
    return at !== null && Number.isFinite(DateTime.toEpochMillis(at)) ? at : null;
  } catch {
    return null;
  }
};

/**
 * The next run an edit leaves, as ScheduledTaskService works it out; `past` for a one-time task
 * turned on or moved to a time that has passed.
 */
const plannedNextRunAt = Effect.fn("ChatBotSchedules.plannedNextRunAt")(function* (
  existing: ScheduledTask,
  next: { readonly enabled: boolean; readonly schedule: ScheduledTaskUpsertSchedule },
) {
  const schedule = normalized(next.schedule);
  if (existing.enabled === next.enabled && isSameSchedule(existing.schedule, schedule)) {
    return existing.nextRunAt;
  }
  if (!next.enabled) return null;
  const now = yield* DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);
  const at = nextRun(schedule, now);
  if (at === null) {
    return schedule.type === "once" ? ("past" as const) : null;
  }
  return DateTime.formatIso(DateTime.toUtc(at));
});

/** Upstream's fire key for one webhook request, or the relay's key for one, hashed or not. */
const isWebhookKey = (taskId: string, key: string) =>
  key.startsWith(`${taskId}:webhook:`) || key.startsWith("webhook:sha256:");

/** Our own saves: who may change the task was checked here, so the save hook lets them through. */
const asGroupWrite = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(GroupScheduleWrite, true));

const make = Effect.gen(function* () {
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const chatBots = yield* ChatBotService.ChatBotService;
  const relay = yield* ChatBotRelay.ChatBotRelay;
  const store = yield* ChatBotStore.ChatBotStore;
  const hook = yield* ChatBotScheduleHook;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const events = yield* ChatBotWebhookEvents.make;
  /** Why each task's webhook requests last went, for a run whose request a drain took. */
  const dropReasons = new Map<string, string>();
  /**
   * Upstream's own run status: a webhook request accepted earlier that never runs fails the task's
   * last run, where its owner sees why. A run in progress records its own outcome instead.
   */
  const recordDropped = Effect.fn("ChatBotSchedules.recordDropped")(function* (
    taskId: string,
    reason: string,
  ) {
    dropReasons.set(taskId, reason);
    const written = yield* sql`
      UPDATE scheduled_tasks SET last_run_status = 'failed', last_run_error = ${reason}
      WHERE task_id = ${taskId} AND last_run_status != 'running'
      RETURNING task_id
    `.pipe(Effect.orElseSucceed(() => []));
    // Through ScheduledTaskService's own feed, so every client's list shows it.
    if (written.length > 0) yield* hook.notifyChanged;
  });

  /** A task that will not run them: its webhook requests go, and it says why if any waited. */
  const dropEvents = (taskId: string, reason: string) =>
    events
      .drop(taskId, "unstarted")
      .pipe(Effect.flatMap((waited) => (waited > 0 ? recordDropped(taskId, reason) : Effect.void)));
  const lock = yield* Semaphore.make(1);
  /** One drain of waiting webhook events at a time, so each task's go to the relay in order. */
  const drainLock = yield* Semaphore.make(1);
  /** Successful mirrors, counted; a sync's list asked for before a task's last one is older. */
  let mirrorSeq = 0;
  const mirroredSeq = new Map<string, number>();
  /** Tasks the relay holds for a group owner or admin to confirm; they do not run. */
  const pendingIds = new Set<string>();
  const followConfirmation = (taskId: string, mirror: Pick<ChatBotSchedule, "confirmedAt">) => {
    // An older relay sends no confirmation at all: nothing waits there.
    if (mirror.confirmedAt === null) pendingIds.add(taskId);
    else pendingIds.delete(taskId);
  };
  const unbind = (taskId: string) =>
    Effect.suspend(() => {
      mirroredSeq.delete(taskId);
      pendingIds.delete(taskId);
      return Effect.andThen(events.drop(taskId, "all"), hook.unbind(taskId));
    });
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const hash = (...parts: ReadonlyArray<string>) =>
    digest.digestHex(Digest.sha256, utf8(parts.join("\u0000")));

  /**
   * The relay's fire key is per due time, so a retried due time gets the same delivery. A webhook
   * request's stays one when hashed (`webhook:sha256:`), so its run never takes the template.
   */
  const relayFireKey = Effect.fn("ChatBotSchedules.relayFireKey")(function* (
    task: ScheduledTask,
    fireKey: string,
  ) {
    const key =
      fireKey.endsWith(":scheduled") && task.nextRunAt !== null
        ? `${task.id}@${task.nextRunAt}`
        : fireKey;
    if (key.length <= 128) return key;
    return `${isWebhookKey(task.id, key) ? "webhook:" : ""}sha256:${yield* hash(key)}`;
  });

  const allTasks = scheduledTasks.list().pipe(
    Effect.map((result) => result.tasks),
    Effect.mapError(
      (error) =>
        new ChatBotScheduleError({ message: `Could not read scheduled tasks: ${error.message}` }),
    ),
  );
  const findTask = (id: string) =>
    allTasks.pipe(Effect.map((tasks) => tasks.find((task) => task.id === id)));

  /** The bot, its owner and the account the group run acts for, from the delivery it serves. */
  const callerContext = Effect.fn("ChatBotSchedules.callerContext")(function* (
    caller: GroupScheduleCaller,
  ) {
    if (caller.subagent) {
      return yield* fail(
        "A delegated task cannot manage the group's scheduled tasks; the group chat's own run can.",
      );
    }
    const deliveryId = caller.originBotDeliveryId;
    if (deliveryId === undefined || deliveryId === "unknown") {
      return yield* fail("Only a run started from a group chat can manage its scheduled tasks.");
    }
    const row = yield* store.get(deliveryId);
    if (row === undefined || !ChatBotStore.OPEN_STATES.includes(row.state)) {
      return yield* fail("This group chat request is no longer open.");
    }
    const bot = (yield* store.bots).find((candidate) => candidate.id === row.envelope.bot.id);
    if (bot === undefined || bot.status !== "active" || bot.threadId !== row.threadId) {
      return yield* fail("This AI is not active in the group.");
    }
    const shell = yield* threads
      .getThreadShell(bot.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) {
      return yield* fail("This AI's thread is gone.");
    }
    return {
      deliveryId,
      bot,
      rootUser: row.envelope.rootUser.userId,
      shell,
      scheduled: row.envelope.trigger.kind === "schedule",
    };
  });

  /** A run a scheduled task woke does its task; it does not make or delete tasks. */
  const notFromSchedule = (context: Caller) =>
    context.scheduled
      ? fail(
          "A run woken by a scheduled task cannot make, change or delete scheduled tasks; ask in the group instead.",
        )
      : Effect.void;

  type Caller = Effect.Success<ReturnType<typeof callerContext>>;

  /** The bot's grant here now, as last synced; the relay checks it again on every write. */
  const mayMakeTasks = (bot: ChatBot) =>
    (bot.groupPermissions ?? grantOfBot(bot).chat).includes("chat.schedules.create");

  const mayManageTasks = (bot: ChatBot) =>
    (bot.groupPermissions ?? grantOfBot(bot).chat).includes("chat.schedules.manage");

  /** A group task of this bot that the caller made, or any of them for the bot's owner. */
  const ownedTask = Effect.fn("ChatBotSchedules.ownedTask")(function* (
    context: Caller,
    taskId: string,
  ) {
    const binding = yield* hook.binding(taskId);
    const task = yield* findTask(taskId);
    if (
      binding === undefined ||
      task === undefined ||
      binding.botId !== context.bot.id ||
      (context.rootUser !== binding.creatorUserId && context.rootUser !== context.bot.ownerUserId)
    ) {
      return yield* fail(NOT_FOUND(taskId));
    }
    return { binding, task };
  });

  const mirrorRequest = (
    task: Pick<ScheduledTask, "title" | "schedule" | "prompt" | "enabled" | "nextRunAt">,
    binding: ChatBotTaskBinding,
    bot: Pick<ChatBot, "ownerUserId"> | undefined,
    requestDeliveryId?: string,
  ): RelayChatBotScheduleUpsertRequest => ({
    creatorUserId: binding.creatorUserId,
    ...(binding.originDeliveryId !== null && binding.creatorUserId !== bot?.ownerUserId
      ? { originDeliveryId: binding.originDeliveryId }
      : {}),
    // The request making the change: who asked decides whether it waits for confirmation.
    ...(requestDeliveryId === undefined
      ? {}
      : { requestDeliveryId: ChatBotDeliveryId.make(requestDeliveryId) }),
    ...mirrorOf(task),
  });

  /** Deletes a group task here, as the group or the relay decided. */
  const deleteLocal = Effect.fn("ChatBotSchedules.deleteLocal")(function* (taskId: string) {
    yield* scheduledTasks
      .delete({ id: ScheduledTaskId.make(taskId) })
      .pipe(Effect.catch(() => Effect.void));
    yield* unbind(taskId);
  });

  /** Tells the relay the task as it stands. A task the relay never took is not kept. */
  const pushMirror = Effect.fn("ChatBotSchedules.pushMirror")(function* (
    task: ScheduledTask,
    known: ChatBotTaskBinding,
    requestDeliveryId?: string,
  ) {
    const binding = (yield* hook.binding(task.id)) ?? known;
    if (binding.mirrorJson === mirrorKey(task)) return { type: "unchanged" } as const;
    const bot = (yield* store.bots).find((candidate) => candidate.id === binding.botId);
    const put = yield* relay.putSchedule(
      binding.botId,
      task.id,
      mirrorRequest(task, binding, bot, requestDeliveryId),
    );
    if (put.type === "ok") {
      mirroredSeq.set(task.id, ++mirrorSeq);
      followConfirmation(task.id, put.value);
      yield* hook.patch(task.id, {
        mirrorJson: mirrorKey(task),
        relayEnabled: put.value.enabled,
      });
      return put;
    }
    if (put.type === "refused") {
      yield* Effect.logWarning("The relay refused a group scheduled task", {
        taskId: task.id,
        code: put.code,
      });
      if (binding.mirrorJson === null) yield* deleteLocal(task.id);
    }
    return put;
  });

  /** Local changes (settings, edits, deletes, runs) reach the relay's mirror. */
  const reconcile = Effect.gen(function* () {
    const tasks = yield* allTasks;
    // Deliveries that have not read their task's prompt yet: their task stays until they do.
    const waiting = new Set(
      (yield* store.open).flatMap((row) =>
        row.state === "queued" && row.envelope.trigger.kind === "schedule"
          ? [row.envelope.trigger.scheduleId]
          : [],
      ),
    );
    for (const binding of yield* hook.bindings) {
      const task = tasks.find((candidate) => candidate.id === binding.taskId);
      if (task !== undefined && spentOnce(task) && !waiting.has(task.id)) {
        yield* scheduledTasks.delete({ id: task.id }).pipe(Effect.catch(() => Effect.void));
      }
      if (task === undefined || (spentOnce(task) && !waiting.has(task.id))) {
        const dropped = yield* relay.dropSchedule(binding.botId, binding.taskId);
        if (dropped !== "unreachable") yield* unbind(binding.taskId);
        continue;
      }
      if (!task.enabled) yield* dropEvents(task.id, "The task was turned off.");
      if (binding.mirrorJson !== mirrorKey(task)) {
        yield* pushMirror(task, binding);
      }
    }
    yield* events.prune;
  });

  /** The relay's full mirror after a sync: what the group deleted or turned off follows here. */
  const align = Effect.fn("ChatBotSchedules.align")(function* (input: {
    readonly bots: ReadonlyArray<ChatBot>;
    readonly schedules: ReadonlyArray<ChatBotSchedule>;
    readonly fetchedSeq?: number;
  }) {
    const bindings = yield* hook.bindings;
    const tasks = yield* allTasks;
    for (const binding of bindings) {
      const bot = input.bots.find((candidate) => candidate.id === binding.botId);
      if (bot === undefined || bot.status === "removed") {
        yield* deleteLocal(binding.taskId);
        continue;
      }
      // Mirrored after this list was asked for: the list does not know it yet.
      const mirrored = mirroredSeq.get(binding.taskId);
      if (input.fetchedSeq !== undefined && mirrored !== undefined && mirrored > input.fetchedSeq) {
        continue;
      }
      const mirror = input.schedules.find(
        (candidate) => candidate.botId === binding.botId && candidate.id === binding.taskId,
      );
      const task = tasks.find((candidate) => candidate.id === binding.taskId);
      if (mirror === undefined) {
        // Deleted in the group, or its creator left: gone here too. One the relay never took is
        // offered again.
        if (binding.mirrorJson !== null || task === undefined) yield* deleteLocal(binding.taskId);
        else yield* pushMirror(task, binding);
        continue;
      }
      followConfirmation(binding.taskId, mirror);
      if (binding.relayEnabled === mirror.enabled) continue;
      // Turned off or on in the group since the relay last told us.
      yield* hook.patch(binding.taskId, { relayEnabled: mirror.enabled });
      // What the relay held for it was dropped there; it never runs.
      if (!mirror.enabled) yield* dropEvents(binding.taskId, "Turned off in the group.");
      if (task !== undefined && task.enabled !== mirror.enabled) {
        yield* scheduledTasks
          .setEnabled({ id: task.id, enabled: mirror.enabled })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not follow a group task's switch", { error }),
            ),
          );
      }
    }
    // Mirrors of tasks this environment no longer has.
    const keyOf = (botId: string, taskId: string) => `${botId}\0${taskId}`;
    const known = new Set(bindings.map((binding) => keyOf(binding.botId, binding.taskId)));
    for (const schedule of input.schedules) {
      if (!known.has(keyOf(schedule.botId, schedule.id))) {
        yield* relay.dropSchedule(schedule.botId, schedule.id);
      }
    }
  });

  const serialized = <A, E>(effect: Effect.Effect<A, E>) => lock.withPermits(1)(effect);

  const summaryOf = (task: ScheduledTask) =>
    chatBotScheduleSummary(task, { pending: pendingIds.has(task.id) });

  /** Turned off by the group; `reason` is on the task before its owner's clients hear of it. */
  const turnOff = Effect.fn("ChatBotSchedules.turnOff")(function* (
    task: ScheduledTask,
    reason: string,
  ) {
    if ((yield* events.drop(task.id, "unstarted")) > 0) yield* recordDropped(task.id, reason);
    yield* hook.patch(task.id, { relayEnabled: false });
    yield* scheduledTasks
      .setEnabled({ id: task.id, enabled: false })
      .pipe(Effect.catch(() => Effect.void));
  });

  type PausedReason = Extract<RelayChatBotFireResponse, { outcome: "paused" }>["reason"];

  /** Why the relay would not run it; what the group changed follows here. */
  const pausedMessage = Effect.fn("ChatBotSchedules.pausedMessage")(function* (
    task: ScheduledTask,
    reason: PausedReason,
  ) {
    switch (reason) {
      case "creator_unavailable": {
        const message = "Turned off: the member who made this task can no longer wake this AI.";
        yield* serialized(turnOff(task, message));
        return message;
      }
      case "disabled":
        yield* serialized(turnOff(task, "Turned off in the group."));
        return "Turned off in the group.";
      case "schedules_off":
        return "Not run: scheduled tasks from the group are turned off for this AI.";
      case "bot_inactive":
        return "Not run: this AI is not active in the group.";
      case "awaiting_confirmation":
        pendingIds.add(task.id);
        return NOT_CONFIRMED;
    }
  });

  const fire = Effect.fn("ChatBotSchedules.fire")(function* (
    task: ScheduledTask,
    binding: ChatBotTaskBinding,
    fireKey: string,
  ) {
    if (isWebhookKey(task.id, fireKey)) return yield* fireWebhook(task, fireKey);
    // The relay runs what it holds: a change not mirrored yet goes first, or the run waits.
    if (binding.mirrorJson !== mirrorKey(task)) {
      const put = yield* serialized(pushMirror(task, binding));
      if (put.type === "unreachable" || put.type === "refused") {
        return yield* new ChatBotScheduleRunError({
          message:
            "The group has not seen this task's latest change yet; it runs at its next time.",
        });
      }
    }
    if (pendingIds.has(task.id))
      return yield* new ChatBotScheduleRunError({ message: NOT_CONFIRMED });
    const key = yield* relayFireKey(task, fireKey);
    const fired = yield* relay.fireSchedule(binding.botId, task.id, key);
    if (fired.type === "unreachable") {
      return yield* new ChatBotScheduleRunError({
        message: "fwai Connect could not be reached; the group task runs at its next time.",
      });
    }
    if (fired.type === "refused") {
      if (fired.code === "chat_bot_not_found") {
        if (binding.mirrorJson !== null) {
          yield* serialized(deleteLocal(task.id));
          return yield* new ChatBotScheduleRunError({ message: "The group deleted this task." });
        }
        yield* serialized(pushMirror(task, binding));
        return yield* new ChatBotScheduleRunError({
          message: "The group had not seen this task yet; it runs next time.",
        });
      }
      return yield* new ChatBotScheduleRunError({
        message: `fwai Connect refused this group task (${fired.code}).`,
      });
    }
    const answer = fired.value;
    switch (answer.outcome) {
      case "fired":
        yield* chatBots.acceptFired(answer.envelope);
        return;
      case "accepted":
        return;
      case "skipped":
        return yield* new ChatBotScheduleRunError({
          message:
            "Skipped: its previous run has not finished, or the group's limit was reached; it runs at its next time.",
        });
      case "paused":
        return yield* new ChatBotScheduleRunError({
          message: yield* pausedMessage(task, answer.reason),
        });
    }
  });

  /**
   * Sends a task's waiting webhook requests to the relay, oldest first, until one has to wait
   * (fwai Connect unreachable, the task's change not mirrored yet, an older relay that skips).
   * What the relay refuses for good drops every request still waiting, and says why.
   */
  const sendWaiting = Effect.fn("ChatBotSchedules.sendWaiting")(function* (taskId: string) {
    const dropped = (reason: string) =>
      events.drop(taskId, "unstarted").pipe(
        Effect.tap(() => Effect.sync(() => dropReasons.set(taskId, reason))),
        Effect.as({ dropped: reason }),
      );
    for (;;) {
      const next = yield* events.nextWaiting(taskId);
      if (next === undefined) return {};
      const read = yield* findTask(taskId).pipe(Effect.result);
      if (read._tag === "Failure") return {};
      const task = read.success;
      const binding = yield* hook.binding(taskId);
      if (task === undefined || binding === undefined) {
        yield* events.drop(taskId, "all");
        return { dropped: "The task was deleted." };
      }
      if (!task.enabled) return yield* dropped("The task was turned off.");
      if (binding.mirrorJson !== mirrorKey(task)) {
        const put = yield* serialized(pushMirror(task, binding));
        if (put.type === "unreachable" || put.type === "refused") return {};
      }
      if (pendingIds.has(taskId)) return yield* dropped(NOT_CONFIRMED);
      const fired = yield* relay.fireSchedule(binding.botId, taskId, next.relayKey, {
        queue: true,
      });
      if (fired.type === "unreachable") return {};
      if (fired.type === "refused") {
        if (fired.code !== "chat_bot_not_found") {
          return yield* dropped(`fwai Connect refused this group task (${fired.code}).`);
        }
        if (binding.mirrorJson !== null) {
          yield* serialized(deleteLocal(taskId));
          return { dropped: "The group deleted this task." };
        }
        yield* serialized(pushMirror(task, binding));
        return {};
      }
      const answer = fired.value;
      switch (answer.outcome) {
        case "fired": {
          // An older relay leaves the fire key out; the run reads its request by it.
          const trigger = answer.envelope.trigger;
          yield* chatBots.acceptFired(
            trigger.kind === "schedule" && trigger.fireKey === undefined
              ? { ...answer.envelope, trigger: { ...trigger, fireKey: next.relayKey } }
              : answer.envelope,
          );
          yield* events.setState(next.seq, "sent");
          break;
        }
        case "accepted":
          yield* events.setState(next.seq, "sent");
          break;
        case "skipped":
          // An older relay that keeps nothing: the next sync tries again.
          return {};
        case "paused":
          return yield* dropped(yield* pausedMessage(task, answer.reason));
      }
    }
  });

  /**
   * One webhook request to a group task (upstream renders its prompt): kept here until the relay
   * holds it, which runs it in order once the bot is free. It fails only when it never runs.
   */
  const fireWebhook = Effect.fn("ChatBotSchedules.fireWebhook")(function* (
    rendered: ScheduledTask,
    fireKey: string,
  ) {
    const task = yield* findTask(rendered.id).pipe(
      Effect.mapError((error) => new ChatBotScheduleRunError({ message: error.message })),
    );
    if (task === undefined) {
      return yield* new ChatBotScheduleRunError({ message: "The task was deleted." });
    }
    if (pendingIds.has(task.id)) {
      return yield* new ChatBotScheduleRunError({ message: NOT_CONFIRMED });
    }
    yield* events.add({
      taskId: task.id,
      fireKey,
      relayKey: yield* relayFireKey(task, fireKey),
      prompt: rendered.prompt,
      template: task.prompt,
    });
    const drained: { readonly dropped?: string } = yield* drainLock.withPermits(1)(
      sendWaiting(task.id),
    );
    if ((yield* events.byFireKey(fireKey)) === undefined) {
      return yield* new ChatBotScheduleRunError({
        message: drained.dropped ?? dropReasons.get(task.id) ?? "The task was deleted.",
      });
    }
  });

  /** After a sync or a mirror pass: webhook requests that waited on either go now, in order. */
  const sendAllWaiting = drainLock
    .withPermits(1)(
      Effect.gen(function* () {
        for (const taskId of yield* events.waitingTaskIds) {
          const drained: { readonly dropped?: string } = yield* sendWaiting(taskId);
          if (drained.dropped !== undefined) yield* recordDropped(taskId, drained.dropped);
        }
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not send the group's waiting webhook requests", { cause }),
      ),
    );

  const save: ChatBotSchedules["Service"]["save"] = Effect.fn("ChatBotSchedules.save")(
    function* (caller, payload) {
      const context = yield* callerContext(caller);
      yield* notFromSchedule(context);
      const input = yield* decodeSave(payload);
      const projectId = context.shell.projectId;
      if (input.projectId !== undefined && String(input.projectId) !== String(projectId)) {
        return yield* fail("A group chat's scheduled task stays in its AI's own project.");
      }
      if (input.bindToCurrentThread === false || input.freshSession === true) {
        return yield* fail(
          "A group chat's scheduled task always continues its AI's thread: leave out bindToCurrentThread and freshSession.",
        );
      }
      const schedule = input.schedule as ScheduledTaskUpsertSchedule | undefined;
      const title = firstLine(input.title);

      if (input.scheduledTaskId !== undefined) {
        const { binding, task: existing } = yield* ownedTask(context, input.scheduledTaskId);
        const merged = {
          title: title ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: schedule ?? (existing.schedule as ScheduledTaskUpsertSchedule),
        };
        // Changing what it runs, or turning it back on, is making a task; only turning it off
        // is managing one.
        const makes =
          merged.title !== existing.title ||
          merged.prompt !== existing.prompt ||
          schedule !== undefined ||
          (merged.enabled && !existing.enabled);
        if (makes ? !mayMakeTasks(context.bot) : !mayManageTasks(context.bot)) {
          return yield* fail("This AI's owner does not let the group change its scheduled tasks.");
        }
        const denial = groupTaskShapeDenial({
          threadId: existing.threadId,
          threadMode: "continue",
          schedule: merged.schedule,
          title: merged.title,
          prompt: merged.prompt,
        });
        if (denial !== undefined) return yield* fail(denial);
        const nextAt = yield* plannedNextRunAt(existing, merged);
        if (nextAt === "past")
          return yield* fail("The run time has passed. Pick a time in the future.");
        const update = scheduledTasks
          .upsert(
            {
              id: existing.id,
              requireExisting: true,
              ...merged,
              projectId: existing.projectId,
              threadId: existing.threadId,
              threadMode: "continue",
              workspaceStrategy: existing.workspaceStrategy,
              modelSelection: existing.modelSelection,
              runtimeMode: existing.runtimeMode,
              interactionMode: existing.interactionMode,
              createdBy: existing.createdBy,
              creationSource: existing.creationSource,
            },
            // Whoever edits it, it keeps running as the member who made it.
            { actingAccountId: existing.actingAccountId },
          )
          .pipe(
            asGroupWrite,
            Effect.mapError(
              (error) =>
                new ChatBotScheduleError({ message: `Could not update: ${error.message}` }),
            ),
          );
        // The relay first: what runs is what the group holds, so a change it refused or never
        // got does not change the task here either.
        const task = yield* serialized(
          Effect.gen(function* () {
            const planned = { ...merged, schedule: normalized(merged.schedule), nextRunAt: nextAt };
            const put = yield* pushMirror({ ...existing, ...planned }, binding, context.deliveryId);
            if (put.type === "unreachable") {
              return yield* fail(
                "fwai Connect could not be reached, so the group cannot see this change; nothing was changed. Try again later.",
              );
            }
            if (put.type === "refused") {
              return yield* fail("The group did not accept this change; nothing was changed.");
            }
            const saved = yield* update.pipe(
              Effect.tapError(() =>
                // Put the group's copy back as the task still is here.
                relay
                  .putSchedule(
                    binding.botId,
                    existing.id,
                    mirrorRequest(existing, binding, context.bot),
                  )
                  .pipe(Effect.ignore),
              ),
            );
            yield* hook.patch(saved.task.id, { mirrorJson: mirrorKey(saved.task) });
            return saved.task;
          }),
        );
        return summaryOf(task);
      }

      if (!mayMakeTasks(context.bot)) {
        return yield* fail("This AI's owner does not let the group make scheduled tasks for it.");
      }
      if (input.prompt === undefined || schedule === undefined) {
        return yield* fail("A new scheduled task needs `prompt` and `schedule`.");
      }
      const prompt = input.prompt;
      const firstSchedule = schedule;
      const denial = groupTaskShapeDenial({
        threadId: context.bot.threadId,
        threadMode: "continue",
        schedule,
        title,
        prompt,
      });
      if (denial !== undefined) return yield* fail(denial);
      // The key is the caller's: another member reusing it gets their own task.
      const id = ScheduledTaskId.make(
        input.clientRequestId === undefined
          ? `scheduled-task:${yield* random.uuidV4()}`
          : `scheduled-task:chat-${(yield* hash(
              context.bot.id,
              context.rootUser,
              caller.requestNamespace,
              input.clientRequestId,
            )).slice(0, 40)}`,
      );
      const replayed = yield* findTask(id);
      if (replayed !== undefined) {
        // A retried creation: its answer again, URL included.
        const { task } = yield* ownedTask(context, id);
        return chatBotScheduleSummary(task, { pending: pendingIds.has(task.id), created: true });
      }
      const binding = {
        taskId: id,
        botId: context.bot.id,
        creatorUserId: context.rootUser,
        originDeliveryId: context.deliveryId,
      };
      // Bound before it exists, so it is never due as a plain task. One critical section with the
      // first mirror, so a sync or a mirror pass never sees the binding without its task.
      const created = yield* serialized(
        Effect.gen(function* () {
          yield* hook.bind(binding);
          const saved = yield* scheduledTasks
            .upsert(
              {
                id,
                title: title ?? firstLine(prompt) ?? "Scheduled task",
                prompt,
                enabled: input.enabled ?? true,
                schedule: firstSchedule,
                projectId,
                threadId: ThreadId.make(context.bot.threadId),
                threadMode: "continue",
                workspaceStrategy: { type: "root" },
                modelSelection: context.shell.modelSelection,
                runtimeMode: context.shell.runtimeMode,
                interactionMode: context.shell.interactionMode,
                createdBy: "agent",
                creationSource: "mcp",
              },
              { actingAccountId: context.rootUser },
            )
            .pipe(asGroupWrite, Effect.result);
          if (saved._tag === "Failure") {
            yield* unbind(id);
            return { type: "failed", message: saved.failure.message } as const;
          }
          const task = saved.success.task;
          const put = yield* pushMirror(
            task,
            { ...binding, mirrorJson: null, relayEnabled: null },
            context.deliveryId,
          );
          if (put.type === "unreachable" || put.type === "refused") {
            yield* deleteLocal(id);
            return { type: "refused", put } as const;
          }
          return { type: "ok", task } as const;
        }),
      );
      if (created.type === "failed") {
        return yield* fail(`Could not schedule the task: ${created.message}`);
      }
      if (created.type === "refused") {
        const put = created.put;
        return yield* fail(
          put.type === "unreachable"
            ? "fwai Connect could not be reached, so the group cannot see this task; nothing was scheduled. Try again later."
            : put.code === "schedule_limit"
              ? "This AI already has 10 group scheduled tasks; delete one first."
              : put.code === "schedules_off"
                ? "This AI's owner does not let the group make scheduled tasks for it."
                : "The group did not accept this task for you; nothing was scheduled.",
        );
      }
      return chatBotScheduleSummary(created.task, {
        pending: pendingIds.has(created.task.id),
        created: true,
      });
    },
  );

  const list: ChatBotSchedules["Service"]["list"] = Effect.fn("ChatBotSchedules.list")(
    function* (caller, payload) {
      const context = yield* callerContext(caller);
      const input = yield* decodeList(payload);
      const mine = new Set(
        (yield* hook.bindings)
          .filter((binding) => binding.botId === context.bot.id)
          .map((binding) => binding.taskId),
      );
      return {
        tasks: (yield* allTasks)
          .filter(
            (task) =>
              mine.has(task.id) &&
              (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
          )
          .map(summaryOf),
      };
    },
  );

  const remove: ChatBotSchedules["Service"]["remove"] = Effect.fn("ChatBotSchedules.remove")(
    function* (caller, payload) {
      const context = yield* callerContext(caller);
      yield* notFromSchedule(context);
      const input = yield* decodeDelete(payload);
      const { binding } = yield* ownedTask(context, input.scheduledTaskId);
      yield* serialized(
        Effect.gen(function* () {
          // fwai: the group decides first, from this request (`chat.schedules.manage` there).
          const dropped = yield* relay.dropSchedule(
            binding.botId,
            binding.taskId,
            context.deliveryId,
          );
          if (dropped === "closed") {
            return yield* new ChatBotScheduleError({
              message:
                "The group does not let you manage its scheduled tasks from this request, or the request is no longer open.",
            });
          }
          if (dropped === "unreachable") {
            return yield* new ChatBotScheduleError({
              message:
                "fwai Connect could not be reached, so the group could not delete this task; nothing was changed. Try again later.",
            });
          }
          yield* scheduledTasks
            .delete({ id: input.scheduledTaskId })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ChatBotScheduleError({ message: `Could not delete: ${error.message}` }),
              ),
            );
          yield* unbind(binding.taskId);
        }),
      );
      return { scheduledTaskId: input.scheduledTaskId, deleted: true };
    },
  );

  yield* hook.register({
    fire,
    mirrorSeq: Effect.sync(() => mirrorSeq),
    synced: (input) =>
      serialized(Effect.andThen(align(input), reconcile)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not follow the group's scheduled tasks", { cause }),
        ),
        Effect.andThen(sendAllWaiting),
      ),
    taskPrompt: Effect.fn("ChatBotSchedules.taskPrompt")(
      function* (trigger) {
        if ((yield* hook.binding(trigger.scheduleId)) === undefined) return undefined;
        const task = yield* findTask(trigger.scheduleId);
        if (task === undefined) return undefined;
        const confirmed = trigger.prompt ?? task.prompt;
        const key = trigger.fireKey;
        const webhook =
          key === undefined ? task.schedule.type === "webhook" : isWebhookKey(task.id, key);
        if (!webhook) return confirmed;
        // A webhook run takes only its request's filled-in prompt, from the template the group
        // confirmed, while the task is on; never the template itself.
        if (!task.enabled || key === undefined) return undefined;
        const event = yield* events.byRelayKey(task.id, key);
        return event !== undefined && event.template === confirmed ? event.prompt : undefined;
      },
      Effect.orElseSucceed(() => undefined),
    ),
    deliveryStarted: (trigger) =>
      // A webhook request whose run read it: no drop counts it from now on.
      (trigger.fireKey === undefined
        ? Effect.void
        : events.started(trigger.scheduleId, trigger.fireKey)
      ).pipe(
        Effect.andThen(serialized(reconcile)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not tidy a spent group scheduled task", { cause }),
        ),
      ),
  });

  yield* scheduledTasks.subscribeList().pipe(
    Stream.runForEach(() =>
      serialized(reconcile).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not mirror the group's scheduled tasks", { cause }),
        ),
        Effect.andThen(sendAllWaiting),
      ),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Group scheduled task mirroring stopped", { cause }),
    ),
    Effect.forkScoped,
  );

  const groupTaskIds = hook.bindings.pipe(
    Effect.map((bindings): ReadonlySet<string> => new Set(bindings.map((b) => b.taskId))),
  );

  return ChatBotSchedules.of({ save, list, remove, groupTaskIds });
});

export const layer = Layer.effect(ChatBotSchedules, make);
