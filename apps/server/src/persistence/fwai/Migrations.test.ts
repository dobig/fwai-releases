import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  migrationManifest,
  runMigrations,
} from "../Migrations.ts";
import AuthAccountPrincipal from "./Migrations/001_AuthAccountPrincipal.ts";
import LinkGroups from "./Migrations/002_LinkGroups.ts";
import LinkRemote from "./Migrations/003_LinkRemote.ts";
import LinkActivity from "./Migrations/004_LinkActivity.ts";
import PersonalAgent from "./Migrations/005_PersonalAgent.ts";
import ScheduledTaskActingAccount from "./Migrations/006_ScheduledTaskActingAccount.ts";
import {
  fillFwaiMigrationGaps,
  fwaiMigrationManifest,
  hasPendingFwaiMigrations,
  withoutFwaiMigrations,
} from "./Migrations.ts";

// The gate Sqlite setup runs migrations behind (its `fwai:` hook).
const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* () {
  const { latest } = yield* checkMigrations();
  return latest < BUILD_MIGRATION_HEAD || (yield* hasPendingFwaiMigrations());
});

const upstreamHead = Math.max(...migrationManifest.map(([id]) => id));
// Upstream's head when fwai recorded its own migrations as 70–75 in upstream's ledger.
const PRE_SPLIT_UPSTREAM_HEAD = 69;

const preSplitMigrations = [
  [70, "AuthAccountPrincipal", AuthAccountPrincipal],
  [71, "LinkGroups", LinkGroups],
  [72, "LinkRemote", LinkRemote],
  [73, "LinkActivity", LinkActivity],
  [74, "PersonalAgent", PersonalAgent],
  [75, "ScheduledTaskActingAccount", ScheduledTaskActingAccount],
] as const;

const FWAI_TABLES = [
  "link_events",
  "projection_link_groups",
  "link_tasks",
  "link_stopped_chains",
  "link_remote_memberships",
  "link_outbox",
  "link_activity",
  "personal_agent",
  "fwai_chat_bot_tasks",
  "fwai_chat_bot_webhook_events",
  "fwai_jobs",
  "fwai_job_items",
  "fwai_job_runs",
  "fwai_job_ops",
];

const ledger = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return rows.map((row) => [row.migration_id, row.name] as const);
  });

const assertFwaiSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `;
  const tableNames = new Set(tables.map((row) => row.name));
  for (const table of FWAI_TABLES) assert.isTrue(tableNames.has(table), table);
  const indexes = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'index'
  `;
  assert.isTrue(indexes.some((row) => row.name === "fwai_chat_bot_deliveries_thread"));
  for (const [table, column] of [
    ["auth_sessions", "principal"],
    ["auth_pairing_links", "principal"],
    ["scheduled_tasks", "acting_account_id"],
  ] as const) {
    const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info(${table})
    `;
    assert.isTrue(
      columns.some((row) => row.name === column),
      `${table}.${column}`,
    );
  }
});

// What a pre-split fwai build left behind: upstream's 1–69, then ours recorded as 70–75.
const makePreSplitDatabase = (throughId = 75) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: PRE_SPLIT_UPSTREAM_HEAD });
    for (const [id, name, migration] of preSplitMigrations) {
      if (id > throughId) break;
      yield* migration;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name, created_at)
        VALUES (${id}, ${name}, ${`2026-11-0${id - 69} 00:00:00`})
      `;
    }
  });

const memory = Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }));

describe("fwai migrations", () => {
  it.effect("a new database runs upstream's migrations, then fwai's in their own ledger", () =>
    Effect.gen(function* () {
      yield* runMigrations();

      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger("fwai_sql_migrations"), fwaiMigrationManifest);
      yield* assertFwaiSchema;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* ledger("fwai_sql_migrations"), fwaiMigrationManifest);
    }).pipe(memory),
  );

  it.effect("moves a pre-split database's 70–75 to the fwai ledger and keeps its data", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* makePreSplitDatabase();
      yield* sql`INSERT INTO personal_agent (id, payload_json) VALUES (1, '{"threadId":"t"}')`;
      yield* sql`INSERT INTO projection_link_groups (link_id, payload_json) VALUES ('l1', '{}')`;
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at, principal)
        VALUES ('s1', 'owner', '[]', 'browser-session-cookie', '2026-11-01', '2026-12-01', '{"accountId":"a"}')
      `;

      // Upstream's own 70+ run once fwai's rows leave its ledger.
      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > PRE_SPLIT_UPSTREAM_HEAD),
      );

      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger("fwai_sql_migrations"), fwaiMigrationManifest);
      const created = yield* sql<{ readonly created_at: string }>`
        SELECT created_at FROM fwai_sql_migrations WHERE migration_id = 1
      `;
      assert.strictEqual(created[0]?.created_at, "2026-11-01 00:00:00");
      yield* assertFwaiSchema;
      const agent = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM personal_agent`;
      assert.deepStrictEqual(agent, [{ payload_json: '{"threadId":"t"}' }]);
      const groups = yield* sql`SELECT link_id FROM projection_link_groups`;
      assert.strictEqual(groups.length, 1);
      const sessions = yield* sql<{
        readonly principal: string;
      }>`SELECT principal FROM auth_sessions`;
      assert.deepStrictEqual(sessions, [{ principal: '{"accountId":"a"}' }]);
    }).pipe(memory),
  );

  it.effect("a database recorded partway through 70–75 runs the rest from the fwai ledger", () =>
    Effect.gen(function* () {
      yield* makePreSplitDatabase(72);

      yield* runMigrations();

      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger("fwai_sql_migrations"), fwaiMigrationManifest);
      yield* assertFwaiSchema;
    }).pipe(memory),
  );

  it.effect("upstream migrations numbered 70 and up run on a reconciled pre-split database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* makePreSplitDatabase();
      yield* runMigrations();

      // Upstream's real 70+ ran above; later ones still on the way are stand-ins up to 120,
      // including ones that alter tables fwai also altered.
      assert.isTrue(
        (yield* ledger("effect_sql_migrations")).some(([id]) => id === 70),
        "upstream's 70 ran",
      );
      const upstreamIds = Array.from(
        { length: 120 - upstreamHead },
        (_, index) => upstreamHead + 1 + index,
      );
      const upstreamNext = Migrator.fromRecord({
        "100_ScheduledTaskThreadModeStandIn": sql`
          ALTER TABLE scheduled_tasks ADD COLUMN thread_mode_stand_in TEXT NOT NULL DEFAULT 'new_thread'
        `,
        "110_AuthConnectDevicesStandIn": sql`ALTER TABLE auth_sessions ADD COLUMN proof_key_stand_in TEXT`,
        ...Object.fromEntries(
          upstreamIds
            .filter((id) => id !== 100 && id !== 110)
            .map((id) => [`${id}_Upstream${id}`, Effect.void]),
        ),
      });
      const executed = yield* Migrator.make({})({ loader: upstreamNext });

      assert.deepStrictEqual(
        executed.map(([id]) => id),
        upstreamIds,
      );
      assert.deepStrictEqual(yield* ledger("fwai_sql_migrations"), fwaiMigrationManifest);
      yield* assertFwaiSchema;
    }).pipe(memory),
  );

  it.effect("counts fwai's pending migrations and pre-split rows as pending work", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.isFalse(yield* hasPendingMigrations());

      const [lastId, lastName] = fwaiMigrationManifest.at(-1)!;
      yield* sql`DELETE FROM fwai_sql_migrations WHERE migration_id = ${lastId}`;
      assert.isTrue(yield* hasPendingMigrations(), "a fwai migration still to run");
      yield* sql`
        INSERT INTO fwai_sql_migrations (migration_id, name) VALUES (${lastId}, ${lastName})
      `;
      assert.isFalse(yield* hasPendingMigrations());

      yield* sql`DROP TABLE fwai_sql_migrations`;
      assert.isTrue(yield* hasPendingMigrations(), "no fwai ledger yet");
    }).pipe(memory),
  );

  it.effect("a pre-split database is pending until its fwai rows move", () =>
    Effect.gen(function* () {
      yield* makePreSplitDatabase();
      yield* runMigrations();
      assert.isFalse(yield* hasPendingMigrations());
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (9075, 'ScheduledTaskActingAccount')
      `;
      assert.isTrue(yield* hasPendingMigrations());
    }).pipe(memory),
  );

  // Upstream's peer link migrations (70, 71, 72, 120) reuse the ids fwai once had: on a pre-split
  // database they only add an empty table, a column on it and an index, and leave links alone.
  it.effect(
    "upstream's peer link migrations add only empty peer link schema to a pre-split database",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* makePreSplitDatabase();
        yield* sql`INSERT INTO projection_link_groups (link_id, payload_json) VALUES ('l1', '{"a":1}')`;
        const linkRowsBefore = yield* sql`SELECT * FROM projection_link_groups`;

        const executed = yield* runMigrations();

        for (const [id, name] of [
          [70, "PeerLinks"],
          [71, "PeerLinkFence"],
          [72, "WaitingLinkRequestIndex"],
          [120, "PeerLinkReachabilityErrors"],
        ] as const) {
          assert.isTrue(
            executed.some(([ran, ranName]) => ran === id && ranName === name),
            `${id}_${name} ran`,
          );
        }
        assert.deepStrictEqual(yield* sql`SELECT * FROM peer_environment_links`, []);
        const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('peer_environment_links')
      `;
        assert.isTrue(columns.some((row) => row.name === "fenced"));
        assert.deepStrictEqual(yield* sql`SELECT * FROM projection_link_groups`, linkRowsBefore);
        yield* assertFwaiSchema;
      }).pipe(memory),
  );

  it.effect("a migration below the recorded head that the database lacks still runs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const head = Math.max(...fwaiMigrationManifest.map(([id]) => id));
      assert.isFalse(fwaiMigrationManifest.some(([id]) => (id as number) === 15));
      assert.isAbove(head, 15);

      // fw Bot's 15 joining the list after a database already reached the head.
      const later = [
        [15, "BotStandIn", sql`CREATE TABLE bot_stand_in (id INTEGER PRIMARY KEY)`],
      ] as const;
      assert.deepStrictEqual(yield* fillFwaiMigrationGaps(later), [[15, "BotStandIn"]]);
      assert.deepStrictEqual(yield* sql`SELECT id FROM bot_stand_in`, []);
      assert.isTrue((yield* ledger("fwai_sql_migrations")).some(([id]) => id === 15));
      assert.deepStrictEqual(yield* fillFwaiMigrationGaps(later), []);
      assert.isFalse(yield* hasPendingFwaiMigrations());

      // A recorded id that went missing makes startup run migrations again.
      yield* sql`DELETE FROM fwai_sql_migrations WHERE migration_id = 15`;
      yield* sql`DELETE FROM fwai_sql_migrations WHERE migration_id = 1`;
      assert.isTrue(yield* hasPendingFwaiMigrations());
    }).pipe(memory),
  );

  it("drops fwai's pre-split rows from a recorded upstream history", () => {
    const recorded = [
      { id: 69, name: "ThreadMessageSearch" },
      ...preSplitMigrations.map(([id, name]) => ({ id, name })),
    ];
    assert.deepStrictEqual(withoutFwaiMigrations(recorded), [
      { id: 69, name: "ThreadMessageSearch" },
    ]);
    assert.deepStrictEqual(withoutFwaiMigrations([{ id: 70, name: "PeerLinks" }]), [
      { id: 70, name: "PeerLinks" },
    ]);
  });
});
