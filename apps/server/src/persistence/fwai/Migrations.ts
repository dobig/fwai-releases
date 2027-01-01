import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import Migration0001 from "./Migrations/001_AuthAccountPrincipal.ts";
import Migration0002 from "./Migrations/002_LinkGroups.ts";
import Migration0003 from "./Migrations/003_LinkRemote.ts";
import Migration0004 from "./Migrations/004_LinkActivity.ts";
import Migration0005 from "./Migrations/005_PersonalAgent.ts";
import Migration0006 from "./Migrations/006_ScheduledTaskActingAccount.ts";
import Migration0007 from "./Migrations/007_ChatBots.ts";
import Migration0008 from "./Migrations/008_ChatBotScheduledTasks.ts";
import Migration0009 from "./Migrations/009_ChatBotDeliveryThreads.ts";
import Migration0010 from "./Migrations/010_ChatBotThreads.ts";
import Migration0011 from "./Migrations/011_ChatBotReplyAttachments.ts";
import Migration0012 from "./Migrations/012_ChatBotWebhookEvents.ts";
import Migration0013 from "./Migrations/013_ScheduledTaskThreads.ts";
import Migration0014 from "./Migrations/014_SyncBindings.ts";
import Migration0017 from "./Migrations/017_LocalExecutions.ts";
import Migration0018 from "./Migrations/018_SyncBindingDevices.ts";
import Migration0019 from "./Migrations/019_LocalDevices.ts";
import Migration0020 from "./Migrations/020_LocalDeviceEnvironment.ts";
import Migration0021 from "./Migrations/021_NotificationCenter.ts";
import Migration0022 from "./Migrations/022_ChatBotTopics.ts";
import Migration0023 from "./Migrations/023_ChatBotMachineCeiling.ts";
import Migration0024 from "./Migrations/024_RunBotDeliveryIndex.ts";
import Migration0025 from "./Migrations/025_FwaiPlugins.ts";
import Migration0026 from "./Migrations/026_ChatBotDeliveryBackground.ts";
import Migration0027 from "./Migrations/027_RelayMessages.ts";
import Migration0028 from "./Migrations/028_AgentRequests.ts";
import Migration0029 from "./Migrations/029_ChatBotMessages.ts";
import Migration0030 from "./Migrations/030_BotJobs.ts";

// fwai's schema has its own ledger so upstream keeps every id in effect_sql_migrations. These run
// after upstream's, so they may alter upstream tables; renumbering or renaming one breaks installs.
const FWAI_MIGRATIONS_TABLE = "fwai_sql_migrations";

const fwaiMigrationEntries = [
  [1, "AuthAccountPrincipal", Migration0001],
  [2, "LinkGroups", Migration0002],
  [3, "LinkRemote", Migration0003],
  [4, "LinkActivity", Migration0004],
  [5, "PersonalAgent", Migration0005],
  [6, "ScheduledTaskActingAccount", Migration0006],
  [7, "ChatBots", Migration0007],
  [8, "ChatBotScheduledTasks", Migration0008],
  [9, "ChatBotDeliveryThreads", Migration0009],
  [10, "ChatBotThreads", Migration0010],
  [11, "ChatBotReplyAttachments", Migration0011],
  [12, "ChatBotWebhookEvents", Migration0012],
  [13, "ScheduledTaskThreads", Migration0013],
  [14, "SyncBindings", Migration0014],
  // 15 and 16 are experimental/fwai-bot's (Bot, Connectors), already shipped in fwai Experimental.
  // Databases without them stop at 24; fillFwaiMigrationGaps runs them once they join this list.
  [17, "LocalExecutions", Migration0017],
  [18, "SyncBindingDevices", Migration0018],
  [19, "LocalDevices", Migration0019],
  [20, "LocalDeviceEnvironment", Migration0020],
  [21, "NotificationCenter", Migration0021],
  [22, "ChatBotTopics", Migration0022],
  [23, "ChatBotMachineCeiling", Migration0023],
  [24, "RunBotDeliveryIndex", Migration0024],
  [25, "FwaiPlugins", Migration0025],
  [26, "ChatBotDeliveryBackground", Migration0026],
  [27, "RelayMessages", Migration0027],
  [28, "AgentRequests", Migration0028],
  [29, "ChatBotMessages", Migration0029],
  [30, "BotJobs", Migration0030],
] as const;

export const fwaiMigrationManifest = fwaiMigrationEntries.map(([id, name]) => [id, name] as const);

const fwaiIdByName = new Map<string, number>(fwaiMigrationManifest.map(([id, name]) => [name, id]));

const loader = Migrator.fromRecord(
  Object.fromEntries(
    fwaiMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
  ),
);

const run = Migrator.make({});

/** Upstream's ledger as it reads once fwai's rows (ids 70–75 before the split) are moved out. */
export function withoutFwaiMigrations<Row extends { readonly name: string }>(
  recorded: ReadonlyArray<Row>,
): Row[] {
  return recorded.filter((row) => !fwaiIdByName.has(row.name));
}

// Before the split our migrations were recorded in effect_sql_migrations as 70–75, the ids upstream
// later used; the migrator skips ids up to the highest recorded, so upstream's 70+ would never run.
// Matched by name: upstream has none of these names, and an early branch numbered them differently.
export const reconcileFwaiMigrations = Effect.fn("reconcileFwaiMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const names = [...fwaiIdByName.keys()];
  const legacyRows = sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations WHERE name IN ${sql.in(names)}
  `;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  // Read first: the write lock is taken only when there is something to move.
  if (ledger.length === 0 || (yield* legacyRows).length === 0) return [];
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* legacyRows;
      if (rows.length === 0) return [];
      yield* sql`CREATE TABLE IF NOT EXISTS ${sql(FWAI_MIGRATIONS_TABLE)} (
        migration_id integer PRIMARY KEY NOT NULL,
        created_at datetime NOT NULL DEFAULT current_timestamp,
        name VARCHAR(255) NOT NULL
      )`;
      const moved: Array<readonly [id: number, name: string]> = [];
      for (const row of rows) {
        const id = fwaiIdByName.get(row.name);
        if (id === undefined) continue;
        yield* sql`
          INSERT OR IGNORE INTO ${sql(FWAI_MIGRATIONS_TABLE)} (migration_id, created_at, name)
          SELECT ${id}, created_at, name FROM effect_sql_migrations
          WHERE migration_id = ${row.migration_id}
        `;
        moved.push([id, row.name]);
      }
      yield* sql`DELETE FROM effect_sql_migrations WHERE name IN ${sql.in(names)}`;
      yield* Effect.log("Moved fwai migrations to their own ledger").pipe(
        Effect.annotateLogs({
          migrations: rows.map((row) => `${row.migration_id}_${row.name}`),
          table: FWAI_MIGRATIONS_TABLE,
        }),
      );
      return moved;
    }),
  );
});

/** Whether startup still has fwai work: rows to move out of upstream's ledger or migrations to run.
 * Sqlite setup asks this, so CLI starts take the ownership lock for them too. */
export const hasPendingFwaiMigrations = Effect.fn("hasPendingFwaiMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('effect_sql_migrations', ${FWAI_MIGRATIONS_TABLE})
  `;
  const names = new Set(tables.map((row) => row.name));
  if (names.has("effect_sql_migrations")) {
    const legacy = yield* sql`
      SELECT 1 FROM effect_sql_migrations WHERE name IN ${sql.in([...fwaiIdByName.keys()])} LIMIT 1
    `;
    if (legacy.length > 0) return true;
  }
  if (!names.has(FWAI_MIGRATIONS_TABLE)) return true;
  return (yield* missingFwaiMigrationIds(fwaiMigrationManifest)).length > 0;
});

const missingFwaiMigrationIds = Effect.fn("missingFwaiMigrationIds")(function* (
  manifest: ReadonlyArray<readonly [id: number, name: string]>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number }>`
    SELECT migration_id FROM ${sql(FWAI_MIGRATIONS_TABLE)}
  `;
  const recorded = new Set(rows.map((row) => row.migration_id));
  return manifest.filter(([id]) => !recorded.has(id)).map(([id]) => id);
});

/** The migrator runs only ids above the highest recorded. fwai ids are taken on parallel branches
 * (fw Bot's 15 and 16 landed in Experimental after 17+ did elsewhere), so a database can miss a
 * lower id: run each one not yet recorded, in id order, recording it in the same transaction. */
export const fillFwaiMigrationGaps = Effect.fn("fillFwaiMigrationGaps")(function* (
  entries: ReadonlyArray<
    readonly [
      id: number,
      name: string,
      migration: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>,
    ]
  >,
) {
  const sql = yield* SqlClient.SqlClient;
  const missing = new Set(yield* missingFwaiMigrationIds(entries.map(([id, name]) => [id, name])));
  const filled: Array<readonly [id: number, name: string]> = [];
  for (const [id, name, migration] of entries) {
    if (!missing.has(id)) continue;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO ${sql(FWAI_MIGRATIONS_TABLE)} (migration_id, name) VALUES (${id}, ${name})`;
        yield* migration.pipe(
          Effect.mapError(
            (cause) =>
              new Migrator.MigrationError({
                cause,
                kind: "Failed",
                message: `Migration "${id}_${name}" failed`,
              }),
          ),
        );
      }),
    );
    filled.push([id, name]);
  }
  return filled;
});

/** Runs after upstream's migrations. A partial upstream run (`toMigrationInclusive`) skips them:
 * its schema may lack the tables they alter. */
export const runFwaiMigrations = Effect.fn("runFwaiMigrations")(function* (
  toMigrationInclusive?: number,
) {
  if (toMigrationInclusive !== undefined) return [];
  // The migrator takes the write lock even with nothing to run; a current database stays read-only.
  if (!(yield* hasPendingFwaiMigrations())) return [];
  const executed = [
    ...(yield* run({ loader, table: FWAI_MIGRATIONS_TABLE })),
    ...(yield* fillFwaiMigrationGaps(fwaiMigrationEntries)),
  ];
  if (executed.length > 0) {
    yield* Effect.log("fwai migrations ran successfully").pipe(
      Effect.annotateLogs({ migrations: executed.map(([id, name]) => `${id}_${name}`) }),
    );
  }
  return executed;
});
