import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: group chat bots. The relay keeps bots and deliveries; this environment keeps the
// bots it last synced (to check an envelope against) and the deliveries it holds, so a restart
// finds the ones it was running and a delivery seen twice runs once.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_chat_bots (
    bot_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    payload_json TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE fwai_chat_bot_deliveries (
    delivery_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    state TEXT NOT NULL,
    envelope_json TEXT NOT NULL,
    mention_bot_ids_json TEXT,
    run_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX fwai_chat_bot_deliveries_state ON fwai_chat_bot_deliveries (state)`;
});
