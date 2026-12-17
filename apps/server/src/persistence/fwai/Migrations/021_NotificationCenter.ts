import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: the notification center of a cloud environment (dobig/fwai_code#473). Each computer's local
// server reports its items here; read and cleared marks are the owner's, so every device sees them.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_notification_computers (
    device_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    environment_id TEXT,
    syncing INTEGER NOT NULL,
    info_floor TEXT,
    last_report_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE fwai_notification_items (
    device_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    at TEXT NOT NULL,
    subject_json TEXT NOT NULL,
    received_at TEXT NOT NULL,
    read_at TEXT,
    cleared_at TEXT,
    PRIMARY KEY (device_id, item_id)
  )`;
  yield* sql`CREATE INDEX fwai_notification_items_kind_at ON fwai_notification_items (kind, at)`;
});
