import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import ChatBotWebhookEvents from "./Migrations/012_ChatBotWebhookEvents.ts";
import ChatBotMachineCeiling from "./Migrations/023_ChatBotMachineCeiling.ts";
import RunBotDeliveryIndex from "./Migrations/024_RunBotDeliveryIndex.ts";
import ChatBotMessages from "./Migrations/029_ChatBotMessages.ts";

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

it.effect(
  "the message channel's tables come in beside webhook events already waiting, run again or not",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ChatBotWebhookEvents;
      yield* sql`INSERT INTO fwai_chat_bot_webhook_events
        (task_id, fire_key, relay_key, prompt, template, state, created_at)
        VALUES ('task-1', 'fire-1', 'relay-1', 'p', 't', 'waiting', '2026-12-27T00:00:00.000Z')`;
      yield* ChatBotMessages;
      // A second run (a restore, a retried start) changes nothing and fails nothing.
      yield* ChatBotMessages;
      const [event] = yield* sql<{
        readonly awaiting_result: number;
        readonly enqueued_binding: string | null;
      }>`SELECT awaiting_result, enqueued_binding FROM fwai_chat_bot_webhook_events`;
      assert.deepStrictEqual(
        { awaiting: Number(event?.awaiting_result), binding: event?.enqueued_binding },
        { awaiting: 0, binding: null },
      );
      yield* sql`INSERT INTO fwai_chat_bot_pending_fires
        (bot_id, schedule_id, fire_key, binding, state, delivery_id, expires_at)
        VALUES ('bot-1', 'task-1', 'k', 'b', 'sent', NULL, 1)`;
      const twice = yield* Effect.exit(
        sql`INSERT INTO fwai_chat_bot_pending_fires
          (bot_id, schedule_id, fire_key, binding, state, delivery_id, expires_at)
          VALUES ('bot-1', 'task-1', 'k', 'b', 'sent', NULL, 1)`,
      );
      assert.strictEqual(twice._tag, "Failure", "one hold per fire");
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'fwai_chat_bot_%'
        ORDER BY name`;
      assert.includeMembers(
        tables.map((table) => table.name),
        [
          "fwai_chat_bot_cancelled_deliveries",
          "fwai_chat_bot_channel",
          "fwai_chat_bot_pending_fires",
          "fwai_chat_bot_schedule_channel",
          "fwai_chat_bot_sends",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
