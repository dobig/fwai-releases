import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: `run_on_local` executions. A row is the execution's card as clients see it; the
// full output lives in byte-offset chunks beside it, capped per execution, so it stays readable
// after the computer that ran the command goes away.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_local_executions (
    execution_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    card_json TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX fwai_local_executions_thread
    ON fwai_local_executions (thread_id, created_at)`;
  yield* sql`CREATE INDEX fwai_local_executions_status ON fwai_local_executions (status)`;
  yield* sql`CREATE TABLE fwai_local_execution_logs (
    execution_id TEXT NOT NULL,
    byte_offset INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (execution_id, byte_offset)
  )`;
});
