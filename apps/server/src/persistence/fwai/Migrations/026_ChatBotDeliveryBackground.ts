import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: a group request whose turns are over while its work goes on: since when and what that
// work says it does, the turns already posted to the group as progress, and when its owner's
// group next hears how it is going. All null for a request that never went to the background.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fwai_chat_bot_deliveries ADD COLUMN background_since TEXT`;
  yield* sql`ALTER TABLE fwai_chat_bot_deliveries ADD COLUMN background_note TEXT`;
  yield* sql`ALTER TABLE fwai_chat_bot_deliveries ADD COLUMN background_tasks INTEGER`;
  yield* sql`ALTER TABLE fwai_chat_bot_deliveries ADD COLUMN progress_rounds_json TEXT`;
  yield* sql`ALTER TABLE fwai_chat_bot_deliveries ADD COLUMN next_report_at TEXT`;
  yield* sql`ALTER TABLE fwai_chat_bot_deliveries ADD COLUMN reports_sent INTEGER`;
});
