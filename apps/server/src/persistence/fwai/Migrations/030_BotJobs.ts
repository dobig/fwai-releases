import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: fwai Bot's jobs (dobig/fwai_code#1085): the job, what belongs to it (steps, conditions,
// what the user said, questions, waits, output, related jobs), the runs that worked on it, and the
// log of changes, which also makes a repeated call count once. Times are epoch milliseconds.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_jobs (
    job_id INTEGER PRIMARY KEY AUTOINCREMENT,
    judgment TEXT NOT NULL,
    state TEXT NOT NULL,
    state_reason TEXT,
    state_since INTEGER NOT NULL,
    checked_at INTEGER NOT NULL,
    chain_id INTEGER,
    last_active_at INTEGER NOT NULL,
    waiting_since INTEGER,
    closed_at INTEGER,
    seen_at INTEGER,
    unfiled INTEGER NOT NULL DEFAULT 0,
    agent_request_id TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    body_json TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS fwai_jobs_active ON fwai_jobs (judgment, last_active_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS fwai_jobs_chain ON fwai_jobs (chain_id)
    WHERE chain_id IS NOT NULL`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS fwai_jobs_agent_request ON fwai_jobs (agent_request_id)
    WHERE agent_request_id IS NOT NULL`;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_job_items (
    item_id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    parent_ref TEXT,
    status TEXT NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    body_json TEXT NOT NULL,
    UNIQUE (job_id, kind, ref)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS fwai_job_items_waits ON fwai_job_items (job_id)
    WHERE kind = 'wait' AND status IN ('waiting', 'still_running')`;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_job_runs (
    job_run_id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    step_ref TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    start_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    wrote_code INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    body_json TEXT NOT NULL,
    UNIQUE (job_id, step_ref, role, attempt)
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS fwai_job_runs_owner ON fwai_job_runs (job_id)
    WHERE role = 'owner' AND status = 'running'`;
  yield* sql`CREATE INDEX IF NOT EXISTS fwai_job_runs_running ON fwai_job_runs (job_id)
    WHERE status = 'running'`;
  yield* sql`CREATE INDEX IF NOT EXISTS fwai_job_runs_thread ON fwai_job_runs (thread_id)`;
  yield* sql`CREATE TABLE IF NOT EXISTS fwai_job_ops (
    op_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    op_id TEXT NOT NULL UNIQUE,
    job_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL,
    before_json TEXT,
    result_json TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS fwai_job_ops_job ON fwai_job_ops (job_id, op_seq)`;
});
