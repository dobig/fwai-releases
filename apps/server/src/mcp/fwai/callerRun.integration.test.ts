import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import * as CallerRun from "./callerRun.ts";

/** The identity `/mcp` auth read, without the modes every thread caller carries. */
const identityOf = (run: CallerRun.FwaiCallerRun | undefined) => {
  if (run === undefined) return undefined;
  const { modes: _modes, runId: _runId, ...identity } = run;
  return Object.keys(identity).length === 0 ? undefined : identity;
};

// R118/R122 with the ids the server really mints: the credential's providerSessionId is the
// registry's own, never the projection's, so nothing may hinge on the two matching.
const threadId = ThreadId.make("thread-integration");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const collaborator = { actingAccountId: "account:bob", runtimeModeCeiling: "approval-required" };
const T0 = DateTime.makeUnsafe("2026-03-01T00:00:00.000Z");
const at = (minutes: number) => DateTime.formatIso(DateTime.add(T0, { minutes }));

const providerThread = (instance: ProviderInstanceId, native: string) =>
  derive.providerThread({
    driver: ProviderDriverKind.make(instance),
    providerInstanceId: instance,
    nativeThreadId: native,
  });

interface Row {
  readonly ordinal: number;
  readonly account?: typeof collaborator;
  readonly completedAt: string | null;
  readonly providerThreadId: string;
  readonly freshContext?: true;
}

const insert = (sql: SqlClient.SqlClient, row: Row) =>
  Effect.gen(function* () {
    const runId = `run-${row.ordinal}`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
        completed_at, payload_json
      )
      VALUES (
        ${runId}, ${threadId}, ${row.ordinal}, 'codex', ${row.providerThreadId},
        ${row.completedAt === null ? "running" : "completed"}, ${at(0)}, ${row.completedAt},
        ${JSON.stringify({
          startedAt: at(0),
          ...(row.freshContext === undefined ? {} : { freshContext: true }),
          ...row.account,
        })}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      )
      VALUES (${`item-${row.ordinal}`}, ${threadId}, ${runId}, ${row.ordinal}, 'user_message',
        'completed', ${at(0)}, '{}')
    `;
  });

/** Issues the thread's credential at `issuedAtMinutes`, then reads the call `/mcp` auth would. */
const callerOf = (rows: ReadonlyArray<Row>, issuedAtMinutes: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    for (const row of rows) yield* insert(sql, row);
    yield* TestClock.setTime(DateTime.toEpochMillis(T0) + issuedAtMinutes * 60_000);
    const registry = yield* McpSessionRegistry.McpSessionRegistry;
    const { config } = yield* registry.issue({ threadId, providerInstanceId: claude });
    const scope = yield* registry.resolve(config.authorizationHeader.replace(/^Bearer /, ""));
    expect(scope?.thread?.providerSessionId).not.toBe(
      derive.providerSession({ providerInstanceId: claude }),
    );
    const calling = rows.at(-1)!;
    const lookup: CallerRun.CallerLookup = {
      projections: Option.some({
        getThreadRecords: () =>
          Effect.succeed({
            thread: { activeProviderThreadId: calling.providerThreadId },
            runs: [
              {
                id: RunId.make(`run-${calling.ordinal}`),
                ordinal: calling.ordinal,
                status: "running",
                providerThreadId: calling.providerThreadId,
              } as unknown as OrchestrationV2Run,
            ],
          }),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      sql: Option.some(sql),
    };
    return identityOf((yield* CallerRun.callerRunFields(lookup, scope!)).fwaiRun);
  }).pipe(
    Effect.provide(
      McpSessionRegistry.layer.pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-integration")),
          }),
        ),
        Layer.provide(NodeHttpServer.layerTest),
        Layer.provide(NodeCrypto.layer),
        Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );

it.effect("a provider switch without /clear keeps a collaborator's earlier run holding", () =>
  callerOf(
    [
      {
        ordinal: 1,
        account: collaborator,
        completedAt: at(5),
        providerThreadId: providerThread(codex, "native-1"),
      },
      { ordinal: 2, completedAt: null, providerThreadId: providerThread(claude, "native-2") },
    ],
    10,
  ).pipe(Effect.map((fwaiRun) => expect(fwaiRun).toEqual(collaborator))),
);

it.effect(
  "background work from a collaborator's run calling under the owner's next run holds",
  () =>
    callerOf(
      [
        {
          ordinal: 1,
          account: collaborator,
          completedAt: at(20),
          providerThreadId: providerThread(claude, "native-1"),
        },
        {
          ordinal: 2,
          completedAt: null,
          providerThreadId: providerThread(claude, "native-2"),
          freshContext: true,
        },
      ],
      10,
    ).pipe(Effect.map((fwaiRun) => expect(fwaiRun).toEqual(collaborator))),
);

it.effect("a new credential and a /clear set the owner free", () =>
  callerOf(
    [
      {
        ordinal: 1,
        account: collaborator,
        completedAt: at(5),
        providerThreadId: providerThread(claude, "native-1"),
      },
      {
        ordinal: 2,
        completedAt: null,
        providerThreadId: providerThread(claude, "native-2"),
        freshContext: true,
      },
    ],
    10,
  ).pipe(Effect.map((fwaiRun) => expect(fwaiRun).toBeUndefined())),
);
