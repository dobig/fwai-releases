import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: the machine side (`fwai.*`) of every group AI on this environment is bounded by one
// ceiling its owner sets (the permissions design §1). No row: the default ceiling.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_chat_bot_machine_ceiling (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    ceiling_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
});
