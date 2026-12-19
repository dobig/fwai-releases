import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: a group AI's topics (dobig/fwai_code#599). Each takes its requests turn by turn in one side
// chat of the bound thread; the messages and deliveries that belong to it say where a reply goes.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_chat_bot_topics (
    topic_id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    bound_thread_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    title TEXT NOT NULL,
    schedule_id TEXT,
    recent_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_active_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX fwai_chat_bot_topics_bot ON fwai_chat_bot_topics (bot_id, last_active_at)`;
  yield* sql`CREATE INDEX fwai_chat_bot_topics_bound ON fwai_chat_bot_topics (bound_thread_id, last_active_at)`;
  yield* sql`CREATE UNIQUE INDEX fwai_chat_bot_topics_schedule
    ON fwai_chat_bot_topics (bot_id, schedule_id) WHERE schedule_id IS NOT NULL`;
  yield* sql`CREATE TABLE fwai_chat_bot_topic_messages (
    bot_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    topic_id TEXT NOT NULL,
    PRIMARY KEY (bot_id, seq)
  )`;
  yield* sql`CREATE TABLE fwai_chat_bot_topic_deliveries (
    delivery_id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL
  )`;
});
