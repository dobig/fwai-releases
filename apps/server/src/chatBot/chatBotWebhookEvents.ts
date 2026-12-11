import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: webhook requests to group tasks, kept until the relay holds each and its run has read the
// prompt filled in from it (`fwai_chat_bot_webhook_events`).

export interface WebhookEvent {
  readonly seq: number;
  readonly taskId: string;
  /** Upstream's: one per request, the same on its retries. */
  readonly fireKey: string;
  /** What the relay knows it by. */
  readonly relayKey: string;
  /** Filled in from the request, its outside content marked untrusted. */
  readonly prompt: string;
  /** The task's prompt it was filled from. */
  readonly template: string;
  /** `waiting` for the relay to take it; `sent` once it holds it; `started` once its run read it. */
  readonly state: "waiting" | "sent" | "started";
}

interface Row {
  readonly seq: number;
  readonly task_id: string;
  readonly fire_key: string;
  readonly relay_key: string;
  readonly prompt: string;
  readonly template: string;
  readonly state: WebhookEvent["state"];
}

const fromRow = (row: Row): WebhookEvent => ({
  seq: row.seq,
  taskId: row.task_id,
  fireKey: row.fire_key,
  relayKey: row.relay_key,
  prompt: row.prompt,
  template: row.template,
  state: row.state,
});

/** A started event is kept this long, for a run that is restarted to read again. */
const STARTED_KEPT_DAYS = 7;
/** One the relay took whose run never came (its delivery expired after a day) goes after this. */
const SENT_KEPT_DAYS = 30;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const one = (rows: ReadonlyArray<Row>) => (rows[0] === undefined ? undefined : fromRow(rows[0]));
  return {
    /** Kept in arrival order; a retried request is the same event. */
    add: Effect.fn("ChatBotWebhookEvents.add")(function* (
      event: Omit<WebhookEvent, "seq" | "state">,
    ) {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO fwai_chat_bot_webhook_events
          (task_id, fire_key, relay_key, prompt, template, state, created_at)
        VALUES (${event.taskId}, ${event.fireKey}, ${event.relayKey}, ${event.prompt},
          ${event.template}, 'waiting', ${at})
        ON CONFLICT (fire_key) DO NOTHING
      `.pipe(Effect.orDie);
    }),
    byFireKey: (fireKey: string) =>
      sql<Row>`SELECT * FROM fwai_chat_bot_webhook_events WHERE fire_key = ${fireKey}`.pipe(
        Effect.map(one),
        Effect.orDie,
      ),
    byRelayKey: (taskId: string, relayKey: string) =>
      sql<Row>`
        SELECT * FROM fwai_chat_bot_webhook_events
        WHERE task_id = ${taskId} AND relay_key = ${relayKey}
        ORDER BY seq LIMIT 1
      `.pipe(Effect.map(one), Effect.orDie),
    /** The task's oldest event the relay has not taken. */
    nextWaiting: (taskId: string) =>
      sql<Row>`
        SELECT * FROM fwai_chat_bot_webhook_events
        WHERE task_id = ${taskId} AND state = 'waiting'
        ORDER BY seq LIMIT 1
      `.pipe(Effect.map(one), Effect.orDie),
    /** Tasks with events the relay has not taken, oldest first. */
    waitingTaskIds: sql<{ readonly task_id: string }>`
      SELECT task_id FROM fwai_chat_bot_webhook_events
      WHERE state = 'waiting' GROUP BY task_id ORDER BY MIN(seq)
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.task_id)),
      Effect.orDie,
    ),
    setState: (seq: number, state: WebhookEvent["state"]) =>
      sql`UPDATE fwai_chat_bot_webhook_events SET state = ${state} WHERE seq = ${seq}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    /** Its run read the prompt: a drop no longer counts it. */
    started: (taskId: string, relayKey: string) =>
      sql`
        UPDATE fwai_chat_bot_webhook_events SET state = 'started'
        WHERE task_id = ${taskId} AND relay_key = ${relayKey}
      `.pipe(Effect.asVoid, Effect.orDie),
    /**
     * The task's events whose runs never come (`unstarted`: waiting, or held by the relay), or all
     * of them; how many had not started.
     */
    drop: Effect.fn("ChatBotWebhookEvents.drop")(function* (
      taskId: string,
      which: "unstarted" | "all",
    ) {
      const rows = yield* sql<{ readonly state: string }>`
        DELETE FROM fwai_chat_bot_webhook_events
        WHERE task_id = ${taskId} AND (${which} = 'all' OR state != 'started')
        RETURNING state
      `.pipe(Effect.orDie);
      return rows.filter((row) => row.state !== "started").length;
    }),
    prune: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const before = (days: number) => DateTime.formatIso(DateTime.subtract(now, { days }));
      yield* sql`
        DELETE FROM fwai_chat_bot_webhook_events
        WHERE (state = 'started' AND created_at < ${before(STARTED_KEPT_DAYS)})
          OR (state = 'sent' AND created_at < ${before(SENT_KEPT_DAYS)})
      `.pipe(Effect.orDie);
    }),
  };
});

export type ChatBotWebhookEvents = Effect.Success<typeof make>;
