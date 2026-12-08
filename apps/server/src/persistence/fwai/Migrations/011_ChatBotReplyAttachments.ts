import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: what `t3_chat_attach` uploaded for a delivery's reply, and the uploads the relay says it
// has left, so a retried or recovered reply sends the same files.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fwai_chat_bot_deliveries ADD COLUMN attachments_json TEXT`;
  yield* sql`ALTER TABLE fwai_chat_bot_deliveries ADD COLUMN reply_uploads_left INTEGER`;
});
