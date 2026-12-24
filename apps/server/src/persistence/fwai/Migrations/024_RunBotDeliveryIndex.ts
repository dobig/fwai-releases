import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: a group chat request's runs, found by the delivery id in the run's payload (its threads,
// stop and cancel), without scanning every run. Only valid payloads: a malformed one is skipped,
// never an error on write. A query uses it only with `json_valid(payload_json)` among its terms.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS fwai_projection_runs_bot_delivery_idx
    ON orchestration_v2_projection_runs(
      json_extract(payload_json, '$.originBotDeliveryId'), thread_id
    )
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.originBotDeliveryId') IS NOT NULL
  `;
});
