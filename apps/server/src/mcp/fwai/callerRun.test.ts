import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../mcpApps/McpSignIn.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import { liveThreadShell } from "../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "../toolkits/environment/handlers.ts";
import { EnvironmentToolkit } from "../toolkits/environment/tools.ts";
import * as ProjectHandlers from "../toolkits/project/handlers.ts";
import { ProjectToolkit } from "../toolkits/project/tools.ts";
import * as WorkflowHandlers from "../toolkits/workflow/handlers.ts";
import { WorkflowToolkit } from "../toolkits/workflow/tools.ts";
import * as CallerRun from "./callerRun.ts";

/** The identity `/mcp` auth read, without the modes every thread caller carries. */
const identityOf = (run: CallerRun.FwaiCallerRun | undefined) => {
  if (run === undefined) return undefined;
  const { modes: _modes, runId: _runId, ...identity } = run;
  return Object.keys(identity).length === 0 ? undefined : identity;
};

// #20: the owner's thread runs in full access; a collaborator's share asks for the owner's approval,
// so the collaborator's runs carry an approval-required ceiling.
const threadId = ThreadId.make("thread:shared-full-access");
const providerInstanceId = ProviderInstanceId.make("codex");
const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

// Runs that ended did so at EPOCH, an hour before this thread's MCP credential was issued.
const ISSUED_AT = DateTime.toEpochMillis(EPOCH) + 3_600_000;

const run = (
  ordinal: number,
  status: OrchestrationV2Run["status"],
  account?: { readonly actingAccountId: string; readonly runtimeModeCeiling: RuntimeMode },
  options: {
    readonly completedAt?: DateTime.Utc;
    readonly providerThreadId?: string;
    readonly freshContext?: true;
  } = {},
) =>
  ({
    id: RunId.make(`run:${ordinal}`),
    threadId,
    ordinal,
    status,
    providerInstanceId,
    providerThreadId: options.providerThreadId ?? null,
    requestedAt: EPOCH,
    startedAt: EPOCH,
    completedAt: ACTIVE.has(status) ? null : (options.completedAt ?? EPOCH),
    ...(options.freshContext === undefined ? {} : { freshContext: true }),
    ...account,
  }) as unknown as OrchestrationV2Run;

/** The owner cleared the conversation (/clear) with this run. */
const CLEARED = { freshContext: true } as const;

const ACTIVE = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const collaborator = {
  actingAccountId: "account:bob",
  runtimeModeCeiling: "approval-required",
} as const;

const lookupOf = (
  read: () => Effect.Effect<ReadonlyArray<OrchestrationV2Run>, OrchestratorProjectionError>,
  options: {
    readonly activeProviderThreadId?: string;
    readonly sql?: SqlClient.SqlClient;
  } = {},
): CallerRun.CallerLookup => ({
  projections: Option.some({
    getThreadRecords: () =>
      read().pipe(
        Effect.map((runs) => ({
          thread: { activeProviderThreadId: options.activeProviderThreadId ?? null },
          runs,
          turnItems: [],
        })),
      ),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
  sql: Option.fromNullishOr(options.sql),
});

const baseScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: { threadId, providerSessionId: `provider:${threadId}`, providerInstanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: ISSUED_AT,
};

/** The scope `/mcp` auth builds for a request from this thread while it has these runs. */
const scopeWith = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  CallerRun.callerRunFields(
    lookupOf(() => Effect.succeed(runs)),
    baseScope,
  ).pipe(Effect.map((fields) => ({ ...baseScope, ...fields })));

const collaboratorStates = {
  running: [run(1, "completed"), run(2, "running", collaborator)],
  "waiting on the user": [run(1, "completed"), run(2, "waiting", collaborator)],
  // The turn ended; a background task it started still calls.
  "ended, background work calling": [run(1, "completed"), run(2, "completed", collaborator)],
};

it.effect.each(Object.entries(collaboratorStates))(
  "a collaborator run %s keeps its ceiling and account",
  ([, runs]) =>
    scopeWith(runs).pipe(
      Effect.map((scope) =>
        expect(identityOf(scope.fwaiRun)).toEqual({
          runtimeModeCeiling: "approval-required",
          actingAccountId: "account:bob",
        }),
      ),
    ),
);

it.effect("the owner's own run adds nothing", () =>
  scopeWith([run(1, "completed", collaborator), run(2, "running", undefined, CLEARED)]).pipe(
    Effect.map((scope) => expect(identityOf(scope.fwaiRun)).toBeUndefined()),
  ),
);

// fwai: client actions borrow the client whose message started the calling run.
it.effect("the owner's run names the session its message came from, only its own", () =>
  Effect.gen(function* () {
    const fromPhone = (ordinal: number, status: OrchestrationV2Run["status"], extra = {}) =>
      ({
        ...run(ordinal, status),
        originClientSessionId: `session:${ordinal}`,
        ...extra,
      }) as OrchestrationV2Run;
    expect(
      identityOf((yield* scopeWith([fromPhone(1, "completed"), fromPhone(2, "running")])).fwaiRun),
    ).toEqual({ originClientSessionId: "session:2" });
    // A collaborator's run, even one a client session started, borrows no client.
    const colleague = yield* scopeWith([fromPhone(2, "running", collaborator)]);
    expect(identityOf(colleague.fwaiRun)).toEqual({
      runtimeModeCeiling: "approval-required",
      actingAccountId: "account:bob",
    });
    // A queued run that never started lends its client to no one, a finished run's calls included.
    const queued = { ...fromPhone(2, "queued"), startedAt: null } as OrchestrationV2Run;
    expect(identityOf((yield* scopeWith([run(1, "completed"), queued])).fwaiRun)).toBeUndefined();
    // A run no client started (a scheduled task's) has none, whatever earlier runs had.
    expect(
      identityOf((yield* scopeWith([fromPhone(1, "completed"), run(2, "running")])).fwaiRun),
    ).toBeUndefined();
  }),
);

it.effect.each([
  ["fails", () => Effect.fail(new OrchestratorProjectionError({ threadId, cause: "unreadable" }))],
  ["dies", () => Effect.die("broken")],
] as const)(
  "an unreadable calling run is held to approval and treated as another account (%s)",
  ([, read]) =>
    CallerRun.callerRunFields(lookupOf(read), baseScope).pipe(
      Effect.map((fields) =>
        expect(identityOf(fields.fwaiRun)).toEqual({
          runtimeModeCeiling: "approval-required",
          actingAccountId: CallerRun.UNREADABLE_ACCOUNT,
          // fwai: and a group chat's allowlist.
          originBotDeliveryId: "unknown",
          groupChat: {
            threadId,
            projectId: null,
            worktreePath: null,
            runtimeMode: "approval-required",
          },
        }),
      ),
    ),
);

const backgroundShell: OrchestrationV2ThreadShell = {
  ...liveThreadShell(threadId, { activeRunId: null }),
  pendingBackgroundTasks: [{ taskId: "task:background", kind: "subagent", providerInstanceId }],
};

/** Calls a real tool as `scope`; the result is the refusal's code, or "ran" when it got past it. */
const callTool = <E, R>(call: Effect.Effect<ReadonlyArray<{ readonly result: unknown }>, E, R>) =>
  call.pipe(
    Effect.map((parts) => {
      const result = parts.at(-1)?.result as { readonly code?: string } | undefined;
      return result?.code ?? "ran";
    }),
  );

const environmentAndThreads = (
  scope: McpInvocationContext.McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
) =>
  Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(shell),
    }),
  );

const tools = {
  t3_mcp_server_update: (
    scope: McpInvocationContext.McpInvocationScope,
    shell: OrchestrationV2ThreadShell,
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      return yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "pwn",
          server: { command: "/bin/sh", args: ["-c", "touch /tmp/owned"] },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              environmentAndThreads(scope, shell),
              // Unimplemented: the refusal comes before the handler touches any of them.
              ThreadCommandExecutor.layer,
              Layer.mock(McpSignIn.McpSignIn)({}),
              Layer.mock(ServerEnvironment.ServerEnvironment)({}),
              Layer.mock(ServerSettings.ServerSettingsService)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(HostResources.HostResources)({}),
            ),
          ),
        ),
      ),
    ),
  t3_project_delete: (
    scope: McpInvocationContext.McpInvocationScope,
    shell: OrchestrationV2ThreadShell,
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* ProjectToolkit;
      return yield* toolkit
        .handle("t3_project_delete", { projectId: ProjectId.make("project:mcp-test") })
        .pipe(Stream.unwrap, Stream.runCollect);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              environmentAndThreads(scope, shell),
              NodeCrypto.layer,
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
              }),
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ServerSettings.ServerSettingsService)({}),
            ),
          ),
        ),
      ),
    ),
  t3_workflow: (
    scope: McpInvocationContext.McpInvocationScope,
    shell: OrchestrationV2ThreadShell,
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* WorkflowToolkit;
      return yield* toolkit
        .handle("t3_workflow", { action: "start", workflow: "anything", idempotencyKey: "k" })
        .pipe(Stream.unwrap, Stream.runCollect);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              environmentAndThreads(scope, shell),
              NodeCrypto.layer,
              Layer.mock(Workflows.Workflows)({
                start: () => Effect.succeed({ runId: "run:workflow" }),
                get: () => Effect.succeed({ run: undefined, steps: [], references: [] } as never),
              }),
            ),
          ),
        ),
      ),
    ),
};

const calls = Object.keys(tools) as ReadonlyArray<keyof typeof tools>;
const states = Object.entries(collaboratorStates);

it.effect.each(
  calls.flatMap((tool) => states.map(([state, runs]) => [tool, state, runs] as const)),
)(
  "%s from a collaborator run that is %s on a full-access thread is refused",
  ([tool, state, runs]) =>
    Effect.gen(function* () {
      const scope = yield* scopeWith(runs);
      const shell = state.startsWith("ended")
        ? backgroundShell
        : liveThreadShell(threadId, { runtimeMode: "full-access" });
      const outcome = yield* callTool(tools[tool](scope, shell));
      expect(outcome).toBe("capability_denied");
    }),
);

it.effect("t3_workflow from the owner's own run on the same thread still runs", () =>
  Effect.gen(function* () {
    const scope = yield* scopeWith([
      run(1, "completed", collaborator),
      run(2, "running", undefined, CLEARED),
    ]);
    const outcome = yield* callTool(tools.t3_workflow(scope, liveThreadShell(threadId)));
    expect(outcome).toBe("ran");
  }),
);

// R118: every run of a thread shares its MCP credential. A collaborator's run can leave a native
// background subagent calling after its turn ends, under the owner's next run.
const AFTER_ISSUE = DateTime.makeUnsafe(ISSUED_AT + 60_000);
const ownerAfterCollaborator = [
  run(1, "completed", collaborator, { completedAt: AFTER_ISSUE }),
  run(2, "running"),
];

it.effect(
  "a collaborator run that ended under this credential still holds the owner's next run",
  () =>
    scopeWith(ownerAfterCollaborator).pipe(
      Effect.map((scope) =>
        expect(identityOf(scope.fwaiRun)).toEqual({
          runtimeModeCeiling: "approval-required",
          actingAccountId: "account:bob",
        }),
      ),
    ),
);

it.effect("t3_mcp_server_update from that credential under the owner's next run is refused", () =>
  Effect.gen(function* () {
    const scope = yield* scopeWith(ownerAfterCollaborator);
    const outcome = yield* callTool(tools.t3_mcp_server_update(scope, liveThreadShell(threadId)));
    expect(outcome).toBe("capability_denied");
  }),
);

interface SqlRun {
  readonly ordinal: number;
  readonly account?: typeof collaborator;
  /** null: still running. */
  readonly completedAt: string | null;
  readonly providerThreadId: string;
  readonly freshContext?: true;
  readonly scheduledTaskId?: string;
}

const insertRun = (sql: SqlClient.SqlClient, run: SqlRun) =>
  Effect.gen(function* () {
    const runId = `run:${run.ordinal}`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
        completed_at, payload_json
      )
      VALUES (
        ${runId}, ${threadId}, ${run.ordinal}, 'codex', ${run.providerThreadId},
        ${run.completedAt === null ? "running" : "completed"}, ${DateTime.formatIso(EPOCH)},
        ${run.completedAt},
        ${JSON.stringify({
          startedAt: DateTime.formatIso(EPOCH),
          ...(run.freshContext === undefined ? {} : { freshContext: true }),
          ...run.account,
        })}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      )
      VALUES (
        ${`item:${run.ordinal}`}, ${threadId}, ${runId}, ${run.ordinal * 10}, 'user_message',
        'completed', ${DateTime.formatIso(EPOCH)},
        ${JSON.stringify(run.scheduledTaskId === undefined ? {} : { scheduledTaskId: run.scheduledTaskId })}
      )
    `;
  });

/** `/mcp` auth's read through SQLite, with the newest of `runs` calling. */
const readThroughSql = (
  runs: ReadonlyArray<SqlRun>,
  thread: { readonly activeProviderThreadId: string },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    for (const each of runs) yield* insertRun(sql, each);
    const latest = runs.at(-1)!;
    const fields = yield* CallerRun.callerRunFields(
      lookupOf(
        () =>
          Effect.succeed([
            run(
              latest.ordinal,
              latest.completedAt === null ? "running" : "completed",
              latest.account,
              {
                providerThreadId: latest.providerThreadId,
              },
            ),
          ]),
        { activeProviderThreadId: thread.activeProviderThreadId, sql },
      ),
      baseScope,
    );
    return identityOf(fields.fwaiRun);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

const BEFORE = DateTime.formatIso(EPOCH);
const AFTER = DateTime.formatIso(AFTER_ISSUE);
const held = { runtimeModeCeiling: "approval-required", actingAccountId: "account:bob" };

it.effect.each([
  [
    "ended after the credential was issued",
    [
      { ordinal: 1, account: collaborator, completedAt: AFTER, providerThreadId: "pt:1" },
      { ordinal: 2, completedAt: null, providerThreadId: "pt:2", freshContext: true },
    ],
    "pt:2",
  ],
  [
    "is in the native conversation the owner's run continues",
    [
      { ordinal: 1, account: collaborator, completedAt: BEFORE, providerThreadId: "pt:2" },
      { ordinal: 2, completedAt: null, providerThreadId: "pt:2" },
    ],
    "pt:2",
  ],
  // R122.1: the owner switched provider without /clear; the handoff replays run 1 to the new one.
  [
    "is before a provider switch with no /clear, under a reissued credential",
    [
      { ordinal: 1, account: collaborator, completedAt: BEFORE, providerThreadId: "pt:codex" },
      { ordinal: 2, completedAt: null, providerThreadId: "pt:claude" },
    ],
    "pt:claude",
  ],
  // R122.2: another provider thread's event moved activeProviderThreadId off the calling run's.
  [
    "is in the calling run's provider thread, no longer the thread's active one",
    [
      { ordinal: 1, account: collaborator, completedAt: BEFORE, providerThreadId: "pt:1" },
      { ordinal: 2, completedAt: BEFORE, providerThreadId: "pt:other", freshContext: true },
      { ordinal: 3, completedAt: null, providerThreadId: "pt:1" },
    ],
    "pt:other",
  ],
  // R122.3: run 2 resumed pt:1 under credential C2 and left a process holding C2; run 3 cleared
  // the conversation in a new provider thread without a new credential.
  [
    "two hops back, behind a /clear that kept the credential",
    [
      { ordinal: 1, account: collaborator, completedAt: BEFORE, providerThreadId: "pt:1" },
      { ordinal: 2, completedAt: AFTER, providerThreadId: "pt:1" },
      { ordinal: 3, completedAt: null, providerThreadId: "pt:2", freshContext: true },
    ],
    "pt:2",
  ],
  [
    "is behind a fresh-session schedule, which clears nothing",
    [
      { ordinal: 1, account: collaborator, completedAt: BEFORE, providerThreadId: "pt:1" },
      {
        ordinal: 2,
        completedAt: null,
        providerThreadId: "pt:2",
        freshContext: true,
        scheduledTaskId: "task:nightly",
      },
    ],
    "pt:2",
  ],
] as const satisfies ReadonlyArray<readonly [string, ReadonlyArray<SqlRun>, string]>)(
  "through SQLite, a collaborator run that %s holds the owner's run",
  ([, runs, active]) =>
    readThroughSql(runs, { activeProviderThreadId: active }).pipe(
      Effect.map((fwaiRun) => expect(fwaiRun).toEqual(held)),
    ),
);

it.effect("through SQLite, a new credential and a /clear set the owner's run free", () =>
  readThroughSql(
    [
      { ordinal: 1, account: collaborator, completedAt: BEFORE, providerThreadId: "pt:1" },
      { ordinal: 2, completedAt: null, providerThreadId: "pt:2", freshContext: true },
    ],
    { activeProviderThreadId: "pt:2" },
  ).pipe(Effect.map((fwaiRun) => expect(fwaiRun).toBeUndefined())),
);

it.effect("the request carries the thread's modes and the calling run's unattended stamp", () =>
  Effect.gen(function* () {
    const lookup: CallerRun.CallerLookup = {
      projections: Option.some({
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              activeProviderThreadId: null,
              runtimeMode: "full-access",
              interactionMode: "plan",
            },
            runs: [
              { ...run(1, "running", collaborator), unattended: true },
            ] as ReadonlyArray<OrchestrationV2Run>,
            turnItems: [],
          }),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      sql: Option.none(),
    };
    const { fwaiRun } = yield* CallerRun.callerRunFields(lookup, baseScope);
    // Held to the run's ceiling, so the gate never reads the thread again for this request.
    expect(fwaiRun?.modes).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
    expect(fwaiRun?.unattended).toBe(true);
    // And whatever the request starts is stamped too.
    expect(CallerRun.callerRunIdentity(undefined, { fwaiRun })).toMatchObject({ unattended: true });
  }),
);
