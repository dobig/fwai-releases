import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: the personal agent's requests on the message channel, kept by the computer that handles
// them (`handling`) and by the one that asked (`asked`), each under its account. The request is
// whole JSON, so new fields need no migration. `fwai_agent_channel` holds small per-account
// values: which path the account is on, the agent computer the relay last named.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_agent_requests (
    account_id TEXT NOT NULL,
    role TEXT NOT NULL,
    request_id TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0,
    reset_count INTEGER NOT NULL DEFAULT 0,
    request_json TEXT,
    open INTEGER NOT NULL DEFAULT 1,
    dirty INTEGER NOT NULL DEFAULT 0,
    confirmed INTEGER NOT NULL DEFAULT 0,
    registered_at TEXT,
    old_path_approval TEXT,
    last_command_id TEXT,
    command_error TEXT,
    forward_json TEXT,
    work_json TEXT,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    PRIMARY KEY (account_id, role, request_id)
  )`;
  yield* sql`CREATE INDEX fwai_agent_requests_open ON fwai_agent_requests (account_id, role, open)`;
  yield* sql`CREATE TABLE fwai_agent_channel (
    account_id TEXT NOT NULL,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (account_id, name)
  )`;
});
