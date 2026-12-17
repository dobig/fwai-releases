import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: the computer holding a sync binding, when a local fwai server registered it. A computer's
// registration replaces its earlier one by device, since its session changes on every reconnect.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fwai_sync_bindings ADD COLUMN device_id TEXT`;
  yield* sql`CREATE INDEX fwai_sync_bindings_device ON fwai_sync_bindings (device_id)`;
});
