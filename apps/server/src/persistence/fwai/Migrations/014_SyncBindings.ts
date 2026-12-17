import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: cloud sync bindings desktops registered here, so a turn knows a folder is synced
// even while the desktop holding it is offline. `session_id` is the desktop's session.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_sync_bindings (
    binding_id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX fwai_sync_bindings_session ON fwai_sync_bindings (session_id)`;
});
