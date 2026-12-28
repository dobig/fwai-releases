import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: the message channel to the relay. Each row belongs to one binding (relay address and
// account) and keeps the whole message as JSON, so new fields need no migration. The channel
// table holds the highest request seq reserved, so a restart never reuses one.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_message_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    binding TEXT NOT NULL,
    type TEXT NOT NULL,
    key TEXT NOT NULL,
    latest INTEGER NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0,
    in_flight INTEGER,
    message_json TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX fwai_message_outbox_key ON fwai_message_outbox (binding, type, key)`;
  yield* sql`CREATE TABLE fwai_message_inbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    binding TEXT NOT NULL,
    id TEXT NOT NULL,
    type TEXT NOT NULL,
    key TEXT NOT NULL,
    state TEXT NOT NULL,
    acked INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    received_at INTEGER NOT NULL,
    finished_at INTEGER,
    delivery_json TEXT,
    UNIQUE (binding, id)
  )`;
  yield* sql`CREATE INDEX fwai_message_inbox_pending ON fwai_message_inbox (binding, state, key, seq)`;
  yield* sql`CREATE INDEX fwai_message_inbox_unacked ON fwai_message_inbox (binding, acked)`;
  yield* sql`CREATE TABLE fwai_message_channel (
    name TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  )`;
});
