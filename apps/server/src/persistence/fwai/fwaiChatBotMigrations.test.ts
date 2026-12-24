import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import ChatBotMachineCeiling from "./Migrations/023_ChatBotMachineCeiling.ts";
import RunBotDeliveryIndex from "./Migrations/024_RunBotDeliveryIndex.ts";

it.effect("keeps one ceiling row for the environment", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ChatBotMachineCeiling;
    yield* sql`INSERT INTO fwai_chat_bot_machine_ceiling (id, ceiling_json, updated_at)
      VALUES (1, '{"fwai":[],"mcpServers":[]}', '2026-12-23T00:00:00.000Z')`;
    const second = yield* Effect.exit(
      sql`INSERT INTO fwai_chat_bot_machine_ceiling (id, ceiling_json, updated_at)
        VALUES (2, '{"fwai":[],"mcpServers":[]}', '2026-12-23T00:00:00.000Z')`,
    );
    assert.strictEqual(second._tag, "Failure");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "a delivery's runs are found through the index, and a malformed payload still writes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL,
      requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL
    )`;
      yield* sql`CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx
      ON orchestration_v2_projection_runs(thread_id, ordinal)`;
      yield* RunBotDeliveryIndex;
      const run = (id: string, thread: string, payload: string) =>
        sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${id}, ${thread}, 1, 'codex', 'completed', '2026-12-24T00:00:00.000Z', ${payload})`;
      yield* run("run-a", "thread-a", '{"originBotDeliveryId":"delivery-1"}');
      yield* run("run-b", "thread-b", "{}");
      yield* run("run-c", "thread-c", "not json");
      // The predicate chatBotDeliveryThreads.ts uses: it must stay index-backed.
      const plan = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.originBotDeliveryId') = ${"delivery-1"}`;
      assert.isTrue(
        plan.some((row) => row.detail.includes("fwai_projection_runs_bot_delivery_idx")),
        JSON.stringify(plan),
      );
      const threads = yield* sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.originBotDeliveryId') = ${"delivery-1"}`;
      assert.deepStrictEqual(
        threads.map((row) => row.thread_id),
        ["thread-a"],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
