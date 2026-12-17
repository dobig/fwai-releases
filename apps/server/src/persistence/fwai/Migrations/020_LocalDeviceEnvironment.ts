import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: the local environment a computer's server is, so clients that know it name the computer
// as they name that environment, also while it is offline.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fwai_local_devices ADD COLUMN environment_id TEXT`;
});
