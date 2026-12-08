import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: every thread a group AI was ever bound to. The relay forgets removed bots after a week
// and each sync replaces `fwai_chat_bots`, so the sidebar keeps a retired group AI's thread in
// Settled from this record.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_chat_bot_threads (thread_id TEXT PRIMARY KEY)`;
  yield* sql`
    INSERT OR IGNORE INTO fwai_chat_bot_threads (thread_id)
    SELECT thread_id FROM fwai_chat_bots
    UNION SELECT thread_id FROM fwai_chat_bot_deliveries
  `;
});
