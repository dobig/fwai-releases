import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: group AIs and group tasks on the message channel: what a delivery sent and waits on, the
// deliveries the relay ended before they came, one-time task fires still open (under their
// message's binding), each group task's channel state, and the binding a webhook fire waits on.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_chat_bot_sends (
    delivery_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    message_id TEXT,
    state TEXT NOT NULL,
    code TEXT,
    body_json TEXT NOT NULL,
    retried INTEGER NOT NULL DEFAULT 0,
    seq INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (delivery_id, kind)
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_chat_bot_cancelled_deliveries (
    delivery_id TEXT PRIMARY KEY NOT NULL,
    expires_at INTEGER NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_chat_bot_pending_fires (
    bot_id TEXT NOT NULL,
    schedule_id TEXT NOT NULL,
    fire_key TEXT NOT NULL,
    binding TEXT NOT NULL,
    state TEXT NOT NULL,
    delivery_id TEXT,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, schedule_id, fire_key)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS fwai_chat_bot_pending_fires_delivery
    ON fwai_chat_bot_pending_fires (delivery_id)`;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_chat_bot_schedule_channel (
    task_id TEXT PRIMARY KEY NOT NULL,
    base_updated_at TEXT,
    pending_key TEXT,
    pending_message_id TEXT,
    refused_key TEXT,
    awaiting_state INTEGER NOT NULL DEFAULT 0,
    confirmed INTEGER,
    follow_enabled INTEGER,
    deleted_by_group INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_chat_bot_channel (
    name TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  )`;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('fwai_chat_bot_webhook_events')`;
  const has = new Set(columns.map((column) => column.name));
  if (!has.has("enqueued_binding")) {
    yield* sql`ALTER TABLE fwai_chat_bot_webhook_events ADD COLUMN enqueued_binding TEXT`;
  }
  if (!has.has("awaiting_result")) {
    yield* sql`ALTER TABLE fwai_chat_bot_webhook_events
      ADD COLUMN awaiting_result INTEGER NOT NULL DEFAULT 0`;
  }
});
