import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: webhook requests to a group task, in arrival order. `waiting` ones the relay has not taken
// yet (unreachable, or the task's change not mirrored); `sent` ones it holds, kept until their
// delivery reads the filled-in prompt. `template` is the task prompt it was filled from.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_chat_bot_webhook_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    fire_key TEXT NOT NULL UNIQUE,
    relay_key TEXT NOT NULL,
    prompt TEXT NOT NULL,
    template TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX fwai_chat_bot_webhook_events_task
    ON fwai_chat_bot_webhook_events (task_id, relay_key)`;
});
