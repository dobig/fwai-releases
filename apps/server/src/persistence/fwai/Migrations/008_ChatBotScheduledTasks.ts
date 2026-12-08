import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: scheduled tasks a group chat made for one of this environment's bots. Its own
// table, not columns on upstream's scheduled_tasks, which an upstream migration may rebuild.
// `mirror_json` is what the relay last took; `relay_enabled` is the relay's on/off as last seen,
// so a sync tells a change made in the group from one made here.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_chat_bot_tasks (
    task_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    creator_user_id TEXT NOT NULL,
    origin_delivery_id TEXT,
    mirror_json TEXT,
    relay_enabled INTEGER,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX fwai_chat_bot_tasks_bot ON fwai_chat_bot_tasks (bot_id)`;
});
