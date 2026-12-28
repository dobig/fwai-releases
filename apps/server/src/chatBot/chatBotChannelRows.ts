import { ChatBot, ChatBotEnvelope } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ChatBotLocalState } from "./ChatBotStore.ts";

// fwai: the rows group AIs and group tasks keep for the message channel (migration 029), read and
// written inside the channel's transactions as well as the service's own.

export type ChatBotSendKind = "running" | "progress" | "reply" | "close";

/** What a delivery sent and waits on, with the relay's answer once it came. */
export interface ChatBotSend {
  readonly deliveryId: string;
  readonly kind: ChatBotSendKind;
  readonly messageId: string | null;
  readonly state: "pending" | "accepted" | "refused";
  readonly code: string | null;
  /** The message body as sent. */
  readonly body: Readonly<Record<string, unknown>>;
  /** Sent again without its files after they were refused. */
  readonly retried: boolean;
  /** The group message it became, once the relay said. */
  readonly seq: number | null;
}

export interface PendingFire {
  readonly botId: string;
  readonly scheduleId: string;
  readonly fireKey: string;
  readonly binding: string;
  /**
   * `sent`: the fire is out; `awaiting_delivery`: it fired and its delivery is still to come;
   * `unanswered`: its run stopped waiting, and an answer may still come.
   */
  readonly state: "sent" | "awaiting_delivery" | "unanswered";
  readonly deliveryId: string | null;
  readonly expiresAt: number;
}

/** A group task's side of the channel: the group's version it last saw and what waits on it. */
export interface ScheduleChannelState {
  readonly taskId: string;
  readonly baseUpdatedAt: string | null;
  /** The mirror key sent and not answered yet; `DELETED_MIRROR` for a delete. */
  readonly pendingKey: string | null;
  readonly pendingMessageId: string | null;
  /** A mirror the relay refused for good; not sent again unchanged. */
  readonly refusedKey: string | null;
  /** The relay said `stale`: the next mirror waits for the group's version. */
  readonly awaitingState: boolean;
  /** Null until the group said; false while it waits for an owner or admin to confirm it. */
  readonly confirmed: boolean | null;
  /** The group turned it on or off: the task here follows. */
  readonly followEnabled: boolean | null;
  /** The group deleted it, or never took it: it goes here too. */
  readonly deletedByGroup: boolean;
}

export const DELETED_MIRROR = "\u0000deleted";

/** A one-time or timed task's run that stopped waiting for its fire's answer fails with this. */
export const CHAT_BOT_FIRE_UNANSWERED =
  "fwai Connect did not answer for this group task in time; it runs at its next time.";

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(Json);
const decodeJson = Schema.decodeUnknownOption(Json);
const decodeStrings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeBot = Schema.encodeSync(Schema.fromJsonString(ChatBot));
const decodeBot = Schema.decodeUnknownOption(Schema.fromJsonString(ChatBot));
const encodeEnvelope = Schema.encodeSync(Schema.fromJsonString(ChatBotEnvelope));
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(ChatBotEnvelope));

const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

export const makeChatBotChannelRows = (sql: SqlClient.SqlClient) => {
  const sendOf = (row: Record<string, unknown>): ChatBotSend => {
    const body = Option.getOrNull(decodeJson(row.body_json));
    return {
      deliveryId: String(row.delivery_id),
      kind: String(row.kind) as ChatBotSendKind,
      messageId: row.message_id === null ? null : String(row.message_id),
      state: String(row.state) as ChatBotSend["state"],
      code: row.code === null ? null : String(row.code),
      body:
        typeof body === "object" && body !== null
          ? (body as Record<string, unknown>)
          : ({} as const),
      retried: Number(row.retried) === 1,
      seq: num(row.seq),
    };
  };
  const fireOf = (row: Record<string, unknown>): PendingFire => ({
    botId: String(row.bot_id),
    scheduleId: String(row.schedule_id),
    fireKey: String(row.fire_key),
    binding: String(row.binding),
    state: String(row.state) as PendingFire["state"],
    deliveryId: row.delivery_id === null ? null : String(row.delivery_id),
    expiresAt: Number(row.expires_at),
  });
  const scheduleOf = (row: Record<string, unknown>): ScheduleChannelState => ({
    taskId: String(row.task_id),
    baseUpdatedAt: row.base_updated_at === null ? null : String(row.base_updated_at),
    pendingKey: row.pending_key === null ? null : String(row.pending_key),
    pendingMessageId: row.pending_message_id === null ? null : String(row.pending_message_id),
    refusedKey: row.refused_key === null ? null : String(row.refused_key),
    awaitingState: Number(row.awaiting_state) === 1,
    confirmed: row.confirmed === null ? null : Number(row.confirmed) === 1,
    followEnabled: row.follow_enabled === null ? null : Number(row.follow_enabled) === 1,
    deletedByGroup: Number(row.deleted_by_group) === 1,
  });

  const sends = {
    get: (deliveryId: string, kind: ChatBotSendKind) =>
      sql<Record<string, unknown>>`
        SELECT * FROM fwai_chat_bot_sends WHERE delivery_id = ${deliveryId} AND kind = ${kind}`.pipe(
        Effect.map((rows) => (rows[0] === undefined ? undefined : sendOf(rows[0]))),
      ),
    /** A new send of its kind, waiting for the relay; any earlier answer is forgotten. */
    put: (input: {
      readonly deliveryId: string;
      readonly kind: ChatBotSendKind;
      /** Null until the channel names it: an answer the send gets at once lands on this row. */
      readonly messageId: string | null;
      readonly body: unknown;
      readonly retried: boolean;
      readonly at: number;
    }) =>
      sql`INSERT INTO fwai_chat_bot_sends
          (delivery_id, kind, message_id, state, code, body_json, retried, seq, updated_at)
        VALUES (${input.deliveryId}, ${input.kind}, ${input.messageId}, 'pending', NULL,
          ${encodeJson(input.body)}, ${input.retried ? 1 : 0}, NULL, ${input.at})
        ON CONFLICT (delivery_id, kind) DO UPDATE SET message_id = excluded.message_id,
          state = 'pending', code = NULL, body_json = excluded.body_json,
          retried = excluded.retried, seq = NULL, updated_at = excluded.updated_at`.pipe(
        Effect.asVoid,
      ),
    /** The relay's answer to the send it is about; false for an older one it replaced. */
    answer: (input: {
      readonly deliveryId: string;
      readonly kind: ChatBotSendKind;
      readonly messageId: string;
      readonly state: "accepted" | "refused";
      readonly code: string | null;
      readonly at: number;
    }) =>
      sql<{ readonly kind: string }>`UPDATE fwai_chat_bot_sends
        SET state = ${input.state}, code = ${input.code}, updated_at = ${input.at}
        WHERE delivery_id = ${input.deliveryId} AND kind = ${input.kind}
          AND (message_id = ${input.messageId} OR message_id IS NULL) AND state = 'pending'
        RETURNING kind`.pipe(Effect.map((rows) => rows.length > 0)),
    /** The id the channel gave the send written just before it, in the same transaction. */
    sent: (deliveryId: string, kind: ChatBotSendKind, messageId: string) =>
      sql`UPDATE fwai_chat_bot_sends SET message_id = ${messageId}
        WHERE delivery_id = ${deliveryId} AND kind = ${kind} AND message_id IS NULL`.pipe(
        Effect.asVoid,
      ),
    /** Nothing will answer what waits (an older relay): `code` answers it. */
    refuseAllPending: (code: string, at: number) =>
      sql<{ readonly delivery_id: string }>`UPDATE fwai_chat_bot_sends
        SET state = 'refused', code = ${code}, updated_at = ${at}
        WHERE state = 'pending' RETURNING delivery_id`.pipe(
        Effect.map((rows) => [...new Set(rows.map((row) => row.delivery_id))]),
      ),
    /**
     * Sends whose message is gone from the outbox (another binding's) are answered with `code`;
     * one still there is still delivered and answered as usual.
     */
    refuseOrphaned: (code: string, at: number) =>
      sql<{ readonly delivery_id: string }>`UPDATE fwai_chat_bot_sends
        SET state = 'refused', code = ${code}, updated_at = ${at}
        WHERE state = 'pending' AND (message_id IS NULL
          OR message_id NOT IN (SELECT id FROM fwai_message_outbox))
        RETURNING delivery_id`.pipe(
        Effect.map((rows) => [...new Set(rows.map((row) => row.delivery_id))]),
      ),
    setSeq: (deliveryId: string, kind: ChatBotSendKind, seq: number) =>
      sql`UPDATE fwai_chat_bot_sends SET seq = ${seq}
        WHERE delivery_id = ${deliveryId} AND kind = ${kind}`.pipe(Effect.asVoid),
    prune: (before: number) =>
      sql`DELETE FROM fwai_chat_bot_sends WHERE updated_at < ${before}
        AND delivery_id NOT IN (SELECT delivery_id FROM fwai_chat_bot_deliveries
          WHERE state IN ('queued', 'starting', 'running', 'waiting', 'failing', 'stopping'))`.pipe(
        Effect.asVoid,
      ),
  };

  const tombstones = {
    has: (deliveryId: string, at: number) =>
      sql<{ readonly delivery_id: string }>`SELECT delivery_id
        FROM fwai_chat_bot_cancelled_deliveries
        WHERE delivery_id = ${deliveryId} AND expires_at > ${at}`.pipe(
        Effect.map((rows) => rows.length > 0),
      ),
    add: (deliveryId: string, until: number) =>
      sql`INSERT INTO fwai_chat_bot_cancelled_deliveries (delivery_id, expires_at)
        VALUES (${deliveryId}, ${until})
        ON CONFLICT (delivery_id) DO UPDATE SET expires_at = excluded.expires_at`.pipe(
        Effect.asVoid,
      ),
    prune: (at: number) =>
      sql`DELETE FROM fwai_chat_bot_cancelled_deliveries WHERE expires_at <= ${at}`.pipe(
        Effect.asVoid,
      ),
  };

  const pendingFires = {
    /** Copies the binding of the fire's own outbox row; none when the send was refused at once. */
    fromOutbox: (input: {
      readonly messageId: string;
      readonly botId: string;
      readonly scheduleId: string;
      readonly fireKey: string;
      readonly expiresAt: number;
    }) =>
      sql`INSERT INTO fwai_chat_bot_pending_fires
          (bot_id, schedule_id, fire_key, binding, state, delivery_id, expires_at)
        SELECT ${input.botId}, ${input.scheduleId}, ${input.fireKey}, binding, 'sent', NULL,
          ${input.expiresAt}
        FROM fwai_message_outbox WHERE id = ${input.messageId}
        ON CONFLICT (bot_id, schedule_id, fire_key) DO UPDATE SET binding = excluded.binding,
          state = 'sent', delivery_id = NULL, expires_at = excluded.expires_at`.pipe(Effect.asVoid),
    get: (botId: string, scheduleId: string, fireKey: string) =>
      sql<Record<string, unknown>>`SELECT * FROM fwai_chat_bot_pending_fires
        WHERE bot_id = ${botId} AND schedule_id = ${scheduleId} AND fire_key = ${fireKey}`.pipe(
        Effect.map((rows) => (rows[0] === undefined ? undefined : fireOf(rows[0]))),
      ),
    remove: (botId: string, scheduleId: string, fireKey: string) =>
      sql<{ readonly fire_key: string }>`DELETE FROM fwai_chat_bot_pending_fires
        WHERE bot_id = ${botId} AND schedule_id = ${scheduleId} AND fire_key = ${fireKey}
        RETURNING fire_key`.pipe(Effect.map((rows) => rows.length > 0)),
    removeForDelivery: (deliveryId: string) =>
      sql<{ readonly schedule_id: string }>`DELETE FROM fwai_chat_bot_pending_fires
        WHERE delivery_id = ${deliveryId} RETURNING schedule_id`.pipe(
        Effect.map((rows) => rows.length > 0),
      ),
    awaitDelivery: (fire: {
      readonly botId: string;
      readonly scheduleId: string;
      readonly fireKey: string;
      readonly deliveryId: string;
      readonly expiresAt: number;
    }) =>
      sql`UPDATE fwai_chat_bot_pending_fires
        SET state = 'awaiting_delivery', delivery_id = ${fire.deliveryId},
          expires_at = ${fire.expiresAt}
        WHERE bot_id = ${fire.botId} AND schedule_id = ${fire.scheduleId}
          AND fire_key = ${fire.fireKey}`.pipe(Effect.asVoid),
    /**
     * Its run stopped waiting for the answer: kept, without holding its task, so an answer that
     * still comes is known as this run's. Only a task's latest such fire is kept. False when the
     * fire was answered (or dropped) meanwhile.
     */
    markUnanswered: Effect.fn("ChatBotChannelRows.markUnanswered")(function* (fire: {
      readonly botId: string;
      readonly scheduleId: string;
      readonly fireKey: string;
      readonly expiresAt: number;
    }) {
      yield* sql`DELETE FROM fwai_chat_bot_pending_fires
        WHERE schedule_id = ${fire.scheduleId} AND state = 'unanswered'`;
      const marked = yield* sql<{ readonly fire_key: string }>`UPDATE fwai_chat_bot_pending_fires
        SET state = 'unanswered', expires_at = ${fire.expiresAt}
        WHERE bot_id = ${fire.botId} AND schedule_id = ${fire.scheduleId}
          AND fire_key = ${fire.fireKey} AND state = 'sent'
        RETURNING fire_key`;
      return marked.length > 0;
    }),
    /** A new complete binding: what waited under any other one goes. */
    removeOtherBindings: (key: string) =>
      sql<Record<string, unknown>>`DELETE FROM fwai_chat_bot_pending_fires
        WHERE binding != ${key} RETURNING *`.pipe(Effect.map((rows) => rows.map(fireOf))),
    removeSchedule: (scheduleId: string) =>
      sql`DELETE FROM fwai_chat_bot_pending_fires WHERE schedule_id = ${scheduleId}`.pipe(
        Effect.asVoid,
      ),
    removeExpired: (at: number) =>
      sql<{ readonly schedule_id: string }>`DELETE FROM fwai_chat_bot_pending_fires
        WHERE expires_at <= ${at} RETURNING schedule_id`.pipe(
        Effect.map((rows) => rows.length > 0),
      ),
    /** Tasks a fire is still open for: a one-time one is not spent until its delivery ran. */
    heldScheduleIds: sql<{ readonly schedule_id: string }>`
      SELECT DISTINCT schedule_id FROM fwai_chat_bot_pending_fires
      WHERE state != 'unanswered'`.pipe(
      Effect.map((rows) => new Set(rows.map((row) => row.schedule_id))),
    ),
  };

  const getSchedule = (taskId: string) =>
    sql<Record<string, unknown>>`SELECT * FROM fwai_chat_bot_schedule_channel
      WHERE task_id = ${taskId}`.pipe(
      Effect.map((rows) => (rows[0] === undefined ? undefined : scheduleOf(rows[0]))),
    );
  const schedules = {
    get: getSchedule,
    list: sql<Record<string, unknown>>`SELECT * FROM fwai_chat_bot_schedule_channel`.pipe(
      Effect.map((rows) => rows.map(scheduleOf)),
    ),
    patch: Effect.fn("ChatBotChannelRows.patch")(function* (
      taskId: string,
      patch: Partial<Omit<ScheduleChannelState, "taskId">>,
    ) {
      const current = (yield* getSchedule(taskId)) ?? {
        taskId,
        baseUpdatedAt: null,
        pendingKey: null,
        pendingMessageId: null,
        refusedKey: null,
        awaitingState: false,
        confirmed: null,
        followEnabled: null,
        deletedByGroup: false,
      };
      const next = { ...current, ...patch };
      const flag = (value: boolean | null) => (value === null ? null : value ? 1 : 0);
      yield* sql`INSERT INTO fwai_chat_bot_schedule_channel (task_id, base_updated_at,
            pending_key, pending_message_id, refused_key, awaiting_state, confirmed,
            follow_enabled, deleted_by_group)
          VALUES (${taskId}, ${next.baseUpdatedAt}, ${next.pendingKey}, ${next.pendingMessageId},
            ${next.refusedKey}, ${next.awaitingState ? 1 : 0}, ${flag(next.confirmed)},
            ${flag(next.followEnabled)}, ${next.deletedByGroup ? 1 : 0})
          ON CONFLICT (task_id) DO UPDATE SET base_updated_at = excluded.base_updated_at,
            pending_key = excluded.pending_key, pending_message_id = excluded.pending_message_id,
            refused_key = excluded.refused_key, awaiting_state = excluded.awaiting_state,
            confirmed = excluded.confirmed, follow_enabled = excluded.follow_enabled,
            deleted_by_group = excluded.deleted_by_group`;
      return next;
    }),
    remove: (taskId: string) =>
      sql`DELETE FROM fwai_chat_bot_schedule_channel WHERE task_id = ${taskId}`.pipe(Effect.asVoid),
    clearAwaitingState: sql`UPDATE fwai_chat_bot_schedule_channel SET awaiting_state = 0`.pipe(
      Effect.asVoid,
    ),
    /** Mirrors nothing will answer go again on the next reconcile. */
    forgetPending: sql<{ readonly task_id: string }>`UPDATE fwai_chat_bot_schedule_channel
      SET pending_key = NULL, pending_message_id = NULL, awaiting_state = 0
      WHERE pending_key IS NOT NULL OR awaiting_state = 1 RETURNING task_id`.pipe(
      Effect.map((rows) => rows.map((row) => row.task_id)),
    ),
    /** Mirrors whose message is gone from the outbox go again on the next reconcile. */
    forgetOrphaned: sql<{ readonly task_id: string }>`UPDATE fwai_chat_bot_schedule_channel
      SET pending_key = NULL, pending_message_id = NULL
      WHERE pending_key IS NOT NULL AND (pending_message_id IS NULL
        OR pending_message_id NOT IN (SELECT id FROM fwai_message_outbox))
      RETURNING task_id`.pipe(Effect.map((rows) => rows.map((row) => row.task_id))),
  };

  const deliveries = {
    get: (deliveryId: string) =>
      sql<Record<string, unknown>>`SELECT delivery_id, bot_id, state, envelope_json,
          progress_rounds_json
        FROM fwai_chat_bot_deliveries WHERE delivery_id = ${deliveryId}`.pipe(
        Effect.map((rows) => {
          const row = rows[0];
          if (row === undefined) return undefined;
          return {
            deliveryId: String(row.delivery_id),
            botId: String(row.bot_id),
            state: String(row.state) as ChatBotLocalState,
            envelope: Option.getOrNull(decodeEnvelope(row.envelope_json)),
            progressRounds:
              row.progress_rounds_json === null
                ? []
                : Option.getOrElse(decodeStrings(row.progress_rounds_json), () => []),
          };
        }),
      ),
    hold: (envelope: ChatBotEnvelope, at: number) =>
      sql<{ readonly delivery_id: string }>`INSERT INTO fwai_chat_bot_deliveries
          (delivery_id, bot_id, thread_id, state, envelope_json, created_at, updated_at)
        VALUES (${envelope.deliveryId}, ${envelope.bot.id}, ${envelope.bot.threadId}, 'queued',
          ${encodeEnvelope(envelope)}, ${iso(at)}, ${iso(at)})
        ON CONFLICT (delivery_id) DO NOTHING
        RETURNING delivery_id`.pipe(Effect.map((rows) => rows.length > 0)),
    setState: (deliveryId: string, state: ChatBotLocalState, at: number) =>
      sql`UPDATE fwai_chat_bot_deliveries SET state = ${state}, updated_at = ${iso(at)}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid),
    addProgressRound: (deliveryId: string, rounds: ReadonlyArray<string>, at: number) =>
      sql`UPDATE fwai_chat_bot_deliveries
        SET progress_rounds_json = ${encodeStrings(rounds)}, updated_at = ${iso(at)}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid),
    clearAttachments: (deliveryId: string) =>
      sql`UPDATE fwai_chat_bot_deliveries SET attachments_json = '[]'
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid),
  };

  /** A reply to group message `seq` leads back to the delivery's topic. */
  const topicMessage = (deliveryId: string, seq: number) =>
    sql`INSERT OR IGNORE INTO fwai_chat_bot_topic_messages (bot_id, seq, topic_id)
      SELECT t.bot_id, ${seq}, t.topic_id FROM fwai_chat_bot_topic_deliveries d
      JOIN fwai_chat_bot_topics t ON t.topic_id = d.topic_id
      WHERE d.delivery_id = ${deliveryId}`.pipe(Effect.asVoid);

  const bots = {
    get: (botId: string) =>
      sql<{ readonly payload_json: string }>`SELECT payload_json FROM fwai_chat_bots
        WHERE bot_id = ${botId}`.pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? undefined
            : Option.getOrUndefined(decodeBot(rows[0].payload_json)),
        ),
      ),
    put: Effect.fn("ChatBotChannelRows.put")(function* (bot: ChatBot) {
      yield* sql`INSERT INTO fwai_chat_bots (bot_id, thread_id, payload_json)
          VALUES (${bot.id}, ${bot.threadId}, ${encodeBot(bot)})
          ON CONFLICT (bot_id) DO UPDATE SET thread_id = excluded.thread_id,
            payload_json = excluded.payload_json`;
      yield* sql`INSERT OR IGNORE INTO fwai_chat_bot_threads (thread_id) VALUES (${bot.threadId})`;
    }),
    remove: (botId: string) =>
      sql`DELETE FROM fwai_chat_bots WHERE bot_id = ${botId}`.pipe(Effect.asVoid),
  };

  const webhook = {
    byRelayKey: (taskId: string, relayKey: string) =>
      sql<{ readonly seq: number; readonly state: string }>`SELECT seq, state
        FROM fwai_chat_bot_webhook_events
        WHERE task_id = ${taskId} AND relay_key = ${relayKey} ORDER BY seq LIMIT 1`.pipe(
        Effect.map((rows) => rows[0]),
      ),
    /** The relay holds it: never back from `started`, which its run already reached. */
    markSent: (taskId: string, relayKey: string) =>
      sql`UPDATE fwai_chat_bot_webhook_events SET state = 'sent', awaiting_result = 0
        WHERE task_id = ${taskId} AND relay_key = ${relayKey} AND state = 'waiting'`.pipe(
        Effect.asVoid,
      ),
    /** Waiting again: the next drain sends it (another binding, or the old path). */
    resend: (taskId: string, relayKey: string) =>
      sql`UPDATE fwai_chat_bot_webhook_events SET awaiting_result = 0, enqueued_binding = NULL
        WHERE task_id = ${taskId} AND relay_key = ${relayKey} AND state = 'waiting'`.pipe(
        Effect.asVoid,
      ),
    /** One event goes, by its key: later ones of the task stay. */
    removeOne: (seq: number) =>
      sql<{ readonly state: string }>`DELETE FROM fwai_chat_bot_webhook_events
        WHERE seq = ${seq} RETURNING state`.pipe(
        Effect.map((rows) => rows.some((row) => row.state !== "started")),
      ),
    dropUnstarted: (taskId: string) =>
      sql<{ readonly seq: number }>`DELETE FROM fwai_chat_bot_webhook_events
        WHERE task_id = ${taskId} AND state != 'started' RETURNING seq`.pipe(
        Effect.map((rows) => rows.length),
      ),
    dropAll: (taskId: string) =>
      sql`DELETE FROM fwai_chat_bot_webhook_events WHERE task_id = ${taskId}`.pipe(Effect.asVoid),
    /** Waiting on the fire just written; skipped by drains while the binding stays. */
    markEnqueued: (seq: number, messageId: string) =>
      sql`UPDATE fwai_chat_bot_webhook_events SET awaiting_result = 1,
          enqueued_binding = (SELECT binding FROM fwai_message_outbox WHERE id = ${messageId})
        WHERE seq = ${seq}
          AND EXISTS (SELECT 1 FROM fwai_message_outbox WHERE id = ${messageId})`.pipe(
        Effect.asVoid,
      ),
  };

  /** A group task's webhook request that never runs fails its last run, where its owner sees why. */
  const recordDropped = (taskId: string, reason: string) =>
    sql<{ readonly task_id: string }>`UPDATE scheduled_tasks
      SET last_run_status = 'failed', last_run_error = ${reason}
      WHERE task_id = ${taskId} AND last_run_status != 'running'
      RETURNING task_id`.pipe(Effect.map((rows) => rows.length > 0));

  /** The run that gave up waiting for its fire's answer did run after all: it succeeded. */
  const recordFiredLate = (taskId: string) =>
    sql<{ readonly task_id: string }>`UPDATE scheduled_tasks
      SET last_run_status = 'succeeded', last_run_error = NULL
      WHERE task_id = ${taskId} AND last_run_status = 'failed'
        AND last_run_error = ${CHAT_BOT_FIRE_UNANSWERED}
      RETURNING task_id`.pipe(Effect.map((rows) => rows.length > 0));

  const tasks = {
    get: (taskId: string) =>
      sql<{
        readonly bot_id: string;
        readonly mirror_json: string | null;
        readonly relay_enabled: number | null;
      }>`SELECT bot_id, mirror_json, relay_enabled FROM fwai_chat_bot_tasks
        WHERE task_id = ${taskId}`.pipe(Effect.map((rows) => rows[0])),
    mirrored: (taskId: string, mirrorJson: string, enabled: boolean) =>
      sql`UPDATE fwai_chat_bot_tasks SET mirror_json = ${mirrorJson},
          relay_enabled = ${enabled ? 1 : 0}
        WHERE task_id = ${taskId}`.pipe(Effect.asVoid),
    setRelayEnabled: (taskId: string, enabled: boolean) =>
      sql`UPDATE fwai_chat_bot_tasks SET relay_enabled = ${enabled ? 1 : 0}
        WHERE task_id = ${taskId}`.pipe(Effect.asVoid),
    /** Unbound here: the group no longer has it, or this computer deleted it. */
    unbind: Effect.fn("ChatBotChannelRows.unbind")(function* (taskId: string) {
      yield* sql`DELETE FROM fwai_chat_bot_tasks WHERE task_id = ${taskId}`;
      yield* webhook.dropAll(taskId);
      yield* pendingFires.removeSchedule(taskId);
      yield* schedules.remove(taskId);
    }),
  };

  const flags = {
    get: (name: string) =>
      sql<{ readonly value: string }>`SELECT value FROM fwai_chat_bot_channel
        WHERE name = ${name}`.pipe(Effect.map((rows) => rows[0]?.value ?? null)),
    set: (name: string, value: string) =>
      sql`INSERT INTO fwai_chat_bot_channel (name, value) VALUES (${name}, ${value})
        ON CONFLICT (name) DO UPDATE SET value = excluded.value`.pipe(Effect.asVoid),
    remove: (name: string) =>
      sql`DELETE FROM fwai_chat_bot_channel WHERE name = ${name}`.pipe(Effect.asVoid),
  };

  return {
    sends,
    tombstones,
    pendingFires,
    schedules,
    deliveries,
    bots,
    webhook,
    tasks,
    flags,
    recordDropped,
    recordFiredLate,
    topicMessage,
  };
};

export type ChatBotChannelRows = ReturnType<typeof makeChatBotChannelRows>;
