import {
  CHAT_BOT_SCHEDULE_NAME_MAX_LENGTH,
  CHAT_BOT_SCHEDULE_PROMPT_MAX_LENGTH,
  type ChatBot,
  type ChatBotSchedule,
  type ChatBotTrigger,
  ScheduledTaskError,
  type ScheduledTask,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: a group chat's scheduled task is an ordinary task plus a `fwai_chat_bot_tasks` row.
// ScheduledTaskService's hooks send a due one to the relay, never the thread, and keep a saved
// one's identity and thread. ChatBotSchedules registers the work here at startup, so neither
// service depends on the other.

/** Why a due group task did not run this time; recorded as the task's last run error. */
export class ChatBotScheduleRunError extends Schema.TaggedError<ChatBotScheduleRunError>()(
  "ChatBotScheduleRunError",
  { message: Schema.String },
) {}

/**
 * Set by ChatBotSchedules around its own saves, which already checked who may change the task.
 * Any other save that names an account (an agent in someone else's run) may not touch a group task.
 */
export const GroupScheduleWrite = Context.Reference<boolean>("t3/chatBot/GroupScheduleWrite", {
  defaultValue: () => false,
});

export interface ChatBotTaskBinding {
  readonly taskId: string;
  readonly botId: string;
  /** The group member it runs as; never changes. */
  readonly creatorUserId: string;
  /** The group delivery it was made in. */
  readonly originDeliveryId: string | null;
  /** What the relay last took, as JSON; null before the first mirror. */
  readonly mirrorJson: string | null;
  /** On or off as the relay last had it; tells a change made in the group from one made here. */
  readonly relayEnabled: boolean | null;
}

/** What ChatBotSchedules does for the hooks; absent until it starts. */
export interface ChatBotScheduleRunner {
  /** A due group task: fails with a reason when it does not run this time. */
  readonly fire: (
    task: ScheduledTask,
    binding: ChatBotTaskBinding,
    fireKey: string,
  ) => Effect.Effect<void, ChatBotScheduleRunError>;
  /** The relay's full list after a sync: deletes and turns off what the group changed. */
  readonly synced: (input: {
    readonly bots: ReadonlyArray<ChatBot>;
    readonly schedules: ReadonlyArray<ChatBotSchedule>;
    /** `mirrorSeq` just before the list was asked for; a task mirrored since is newer than it. */
    readonly fetchedSeq?: number;
  }) => Effect.Effect<void>;
  /** Counts successful mirrors; read right before a sync asks for the list. */
  readonly mirrorSeq: Effect.Effect<number>;
  /**
   * What a scheduled delivery runs: the prompt a group owner or admin confirmed, or for a webhook
   * request the prompt filled in from it. Undefined once the task is deleted.
   */
  readonly taskPrompt: (trigger: ScheduleTrigger) => Effect.Effect<string | undefined>;
  /** A scheduled delivery read its task's prompt and was dispatched: a spent one-time task goes. */
  readonly deliveryStarted: (trigger: ScheduleTrigger) => Effect.Effect<void>;
}

export type ScheduleTrigger = Pick<
  Extract<ChatBotTrigger, { readonly kind: "schedule" }>,
  "scheduleId" | "prompt" | "fireKey"
>;

export class ChatBotScheduleHook extends Context.Service<
  ChatBotScheduleHook,
  {
    readonly binding: (taskId: string) => Effect.Effect<ChatBotTaskBinding | undefined>;
    readonly bindings: Effect.Effect<ReadonlyArray<ChatBotTaskBinding>>;
    /** Written before the task itself, so it is never due as a plain task. */
    readonly bind: (
      binding: Pick<ChatBotTaskBinding, "taskId" | "botId" | "creatorUserId" | "originDeliveryId">,
    ) => Effect.Effect<void>;
    readonly patch: (
      taskId: string,
      patch: { readonly mirrorJson?: string; readonly relayEnabled?: boolean },
    ) => Effect.Effect<void>;
    readonly unbind: (taskId: string) => Effect.Effect<void>;
    readonly register: (runner: ChatBotScheduleRunner) => Effect.Effect<void>;
    readonly runner: Effect.Effect<ChatBotScheduleRunner | undefined>;
    /** Tells ScheduledTaskService's list subscribers about a write made here, once it is set. */
    readonly notifyChanged: Effect.Effect<void>;
    readonly setNotifyChanged: (notify: Effect.Effect<void>) => Effect.Effect<void>;
  }
>()("t3/chatBot/ChatBotScheduleHook") {}

interface BindingRow {
  readonly task_id: string;
  readonly bot_id: string;
  readonly creator_user_id: string;
  readonly origin_delivery_id: string | null;
  readonly mirror_json: string | null;
  readonly relay_enabled: number | null;
}

const fromRow = (row: BindingRow): ChatBotTaskBinding => ({
  taskId: row.task_id,
  botId: row.bot_id,
  creatorUserId: row.creator_user_id,
  originDeliveryId: row.origin_delivery_id,
  mirrorJson: row.mirror_json,
  relayEnabled: row.relay_enabled === null ? null : row.relay_enabled === 1,
});

export const layer = Layer.effect(
  ChatBotScheduleHook,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runner = yield* Ref.make<ChatBotScheduleRunner | undefined>(undefined);
    const notify = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    return ChatBotScheduleHook.of({
      binding: Effect.fn("ChatBotScheduleHook.binding")(function* (taskId) {
        const rows = yield* sql<BindingRow>`
          SELECT * FROM fwai_chat_bot_tasks WHERE task_id = ${taskId}
        `.pipe(Effect.orDie);
        return rows[0] === undefined ? undefined : fromRow(rows[0]);
      }),
      bindings: sql<BindingRow>`SELECT * FROM fwai_chat_bot_tasks ORDER BY created_at`.pipe(
        Effect.map((rows) => rows.map(fromRow)),
        Effect.orDie,
      ),
      bind: Effect.fn("ChatBotScheduleHook.bind")(function* (binding) {
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO fwai_chat_bot_tasks
            (task_id, bot_id, creator_user_id, origin_delivery_id, created_at)
          VALUES (${binding.taskId}, ${binding.botId}, ${binding.creatorUserId},
            ${binding.originDeliveryId}, ${at})
          ON CONFLICT (task_id) DO NOTHING
        `.pipe(Effect.orDie);
      }),
      patch: Effect.fn("ChatBotScheduleHook.patch")(function* (taskId, patch) {
        yield* sql`
          UPDATE fwai_chat_bot_tasks SET
            mirror_json = COALESCE(${patch.mirrorJson ?? null}, mirror_json),
            relay_enabled = COALESCE(${
              patch.relayEnabled === undefined ? null : patch.relayEnabled ? 1 : 0
            }, relay_enabled)
          WHERE task_id = ${taskId}
        `.pipe(Effect.orDie);
      }),
      unbind: Effect.fn("ChatBotScheduleHook.unbind")(function* (taskId) {
        yield* sql`DELETE FROM fwai_chat_bot_tasks WHERE task_id = ${taskId}`.pipe(Effect.orDie);
      }),
      register: Effect.fn("ChatBotScheduleHook.register")((next: ChatBotScheduleRunner) =>
        Ref.set(runner, next),
      ),
      runner: Ref.get(runner),
      notifyChanged: Effect.flatten(Ref.get(notify)),
      setNotifyChanged: Effect.fn("ChatBotScheduleHook.setNotifyChanged")(function* (next) {
        yield* Ref.set(notify, next);
      }),
    });
  }),
);

const refused = (message: string, taskId: string) =>
  new ScheduledTaskError({ message, taskId: taskId as ScheduledTask["id"] });

/**
 * Why a group task may not be saved like this: it stays on its bot's thread, and the group sees
 * its whole name and prompt. Timers keep upstream's own floor of one minute; webhooks may run.
 */
export const groupTaskShapeDenial = (task: {
  readonly threadId: string | null;
  readonly threadMode: ScheduledTaskThreadMode;
  readonly schedule: ScheduledTask["schedule"] | ScheduledTaskUpsertSchedule;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
}): string | undefined => {
  if (task.title !== undefined && task.title.length > CHAT_BOT_SCHEDULE_NAME_MAX_LENGTH) {
    return `A group chat's scheduled task needs a title of at most ${CHAT_BOT_SCHEDULE_NAME_MAX_LENGTH} characters.`;
  }
  if (task.prompt !== undefined && task.prompt.length > CHAT_BOT_SCHEDULE_PROMPT_MAX_LENGTH) {
    return `A group chat's scheduled task needs a prompt of at most ${CHAT_BOT_SCHEDULE_PROMPT_MAX_LENGTH} characters, so the group can read all of it.`;
  }
  if (task.threadId === null || task.threadMode !== "continue") {
    return "A group chat's scheduled task stays in its AI's thread and continues its conversation.";
  }
  return undefined;
};

/**
 * The hooks ScheduledTaskService calls. Without the service (its own tests) they do what the
 * service did before: a task is never a group task there.
 */
export const hooks = Effect.gen(function* () {
  const hook = yield* Effect.serviceOption(ChatBotScheduleHook);
  return {
    /** Piped onto a due task's send: a group task goes to the relay instead, never to the thread. */
    instead:
      (task: ScheduledTask, fireKey: string) =>
      <A, E, R>(
        send: Effect.Effect<A, E, R>,
      ): Effect.Effect<A | void, E | ChatBotScheduleRunError, R> =>
        Option.isNone(hook)
          ? send
          : Effect.gen(function* () {
              const binding = yield* hook.value.binding(task.id);
              if (binding === undefined) return yield* send;
              const runner = yield* hook.value.runner;
              if (runner === undefined) {
                return yield* new ChatBotScheduleRunError({
                  message: "Group chat scheduled tasks are not ready yet.",
                });
              }
              return yield* runner.fire(task, binding, fireKey);
            }),
    /** ScheduledTaskService's own change notification, for writes ChatBotSchedules makes. */
    changed: (notify: Effect.Effect<void>) =>
      Option.isNone(hook) ? Effect.void : hook.value.setNotifyChanged(notify),
    /**
     * The account a save runs as. A group task keeps the one it was made for, whoever edits it,
     * and stays on its bot's thread; anything else keeps the service's own rule.
     */
    saving: Effect.fn("ChatBotScheduleHook.saving")(function* (
      existing: ScheduledTask | null,
      options: { readonly actingAccountId?: string | undefined } | undefined,
      next: {
        readonly id: string;
        readonly threadId: string | null;
        readonly threadMode: ScheduledTaskThreadMode;
        readonly schedule: ScheduledTask["schedule"];
        /** What the task asks for, as saved. */
        readonly input: { readonly title: string; readonly prompt: string };
      },
    ) {
      const fallback = options?.actingAccountId ?? existing?.actingAccountId;
      if (Option.isNone(hook)) return fallback;
      const binding = yield* hook.value.binding(next.id);
      if (binding === undefined) return fallback;
      // The owner's own saves (settings, their agent) name no account; someone else's run does.
      if (options?.actingAccountId !== undefined && !(yield* GroupScheduleWrite)) {
        return yield* refused(
          "This scheduled task belongs to a group chat; only its group or this environment's owner can change it.",
          next.id,
        );
      }
      const denial = groupTaskShapeDenial({
        ...next,
        title: next.input.title,
        prompt: next.input.prompt,
      });
      if (denial !== undefined) return yield* refused(denial, next.id);
      if (existing !== null && existing.threadId !== null && next.threadId !== existing.threadId) {
        return yield* refused("A group chat's scheduled task stays in its AI's thread.", next.id);
      }
      return existing === null ? binding.creatorUserId : existing.actingAccountId;
    }),
  };
});
