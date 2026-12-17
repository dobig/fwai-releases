import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: the computers whose local servers have served this cloud environment, kept after they go
// offline so "none online" differs from "never installed" and a thread's computer keeps its name.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_local_devices (
    device_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    os_version TEXT NOT NULL,
    arch TEXT NOT NULL,
    shell TEXT NOT NULL,
    app_version TEXT,
    enabled INTEGER NOT NULL,
    synced_folders_json TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  )`;
});
