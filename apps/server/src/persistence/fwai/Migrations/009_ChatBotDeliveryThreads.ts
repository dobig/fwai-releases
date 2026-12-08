import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: which threads ever took a group delivery is asked on every personal agent and
// collaborator thread lookup.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX IF NOT EXISTS fwai_chat_bot_deliveries_thread ON fwai_chat_bot_deliveries (thread_id)`;
});
