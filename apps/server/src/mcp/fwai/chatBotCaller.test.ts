import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { callerRunFields } from "./chatBotCaller.ts";
import type { FwaiCallerRun } from "./callerRun.ts";

/** The identity `/mcp` auth read, without the modes every thread caller carries. */
const identityOf = (run: FwaiCallerRun | undefined) => {
  if (run === undefined) return undefined;
  const { modes: _modes, runId: _runId, ...identity } = run;
  return Object.keys(identity).length === 0 ? undefined : identity;
};

// Who an MCP call acts as. A bound thread may also be the owner's: a call is the group's whenever
// it could come from the group's work, and when the runs cannot be read. The store here filters
// runs the way ProjectionStore does (`runStatuses`, `includeLatestRun`). The session taint with
// the real registry, orchestrator and SQLite store: chatBotCaller.session.integration.test.ts.

const threadId = ThreadId.make("thread-bot");
const ownerThread = ProviderThreadId.make("provider-thread-1");
const otherThread = ProviderThreadId.make("provider-thread-2");
/** A conversation whose session never made an MCP call before this test's. */
const quietThread = ProviderThreadId.make("provider-thread-quiet");
const started = DateTime.makeUnsafe("2026-12-05T10:00:00.000Z");
/** When the caller's credential was issued: after `started`. */
const issuedAt = DateTime.toEpochMillis(started) + 60_000;

const run = (
  id: string,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  extra: Partial<OrchestrationV2Run> = {},
) =>
  ({
    id,
    threadId,
    ordinal,
    status,
    providerThreadId: ownerThread,
    startedAt: status === "queued" ? null : started,
    completedAt: status === "completed" ? started : null,
    ...extra,
  }) as unknown as OrchestrationV2Run;

const groupRun = (status: OrchestrationV2Run["status"], ordinal = 1) =>
  run("run-group", ordinal, status, {
    actingAccountId: "alice",
    originBotDeliveryId: "delivery-1",
    botDeliveryId: "delivery-1",
    runtimeModeCeiling: "auto",
  });

const lookup = (runs: ReadonlyArray<OrchestrationV2Run>) => ({
  projections: Option.some({
    getThreadRecords: (
      _threadId: ThreadId,
      _fields: ReadonlyArray<string>,
      filter?: ProjectionStore.ProjectionRecordFilter,
    ) => {
      const latest = runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
      const filtered =
        filter?.runStatuses === undefined
          ? runs
          : runs.filter(
              (candidate) =>
                filter.runStatuses!.includes(candidate.status) ||
                (filter.includeLatestRun === true && candidate === latest),
            );
      return Effect.succeed({
        thread: {
          id: threadId,
          projectId: ProjectId.make("project-bot"),
          worktreePath: null,
          runtimeMode: "full-access",
        },
        runs: filtered,
        turnItems: [],
        providerThreads: [
          { id: ownerThread, providerSessionId: "session-1", pendingBackgroundTasks: [] },
          { id: otherThread, providerSessionId: "session-2", pendingBackgroundTasks: [] },
          { id: quietThread, providerSessionId: "session-quiet", pendingBackgroundTasks: [] },
        ],
      });
    },
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
  sql: Option.none(),
});

const fields = (runs: ReadonlyArray<OrchestrationV2Run>, session = "session-1") =>
  callerRunFields(lookup(runs), {
    thread: {
      threadId,
      providerSessionId: session,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    issuedAt,
  }).pipe(
    Effect.map(({ fwaiRun }) => {
      const identity = identityOf(fwaiRun);
      return identity === undefined ? {} : { fwaiRun: identity };
    }),
  );

it.effect("the group's own run is restricted, answers the group and keeps its ceiling", () =>
  Effect.gen(function* () {
    const { fwaiRun } = yield* fields([groupRun("running")]);
    assert.deepStrictEqual(fwaiRun, {
      originBotDeliveryId: "delivery-1",
      botDeliveryId: "delivery-1",
      runtimeModeCeiling: "auto",
      actingAccountId: "alice",
      groupChat: {
        threadId,
        projectId: ProjectId.make("project-bot"),
        worktreePath: null,
        runtimeMode: "auto",
      },
    });
  }),
);

it.effect("a group run only queued behind the owner's turn leaves the owner's calls alone", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(
      yield* fields([groupRun("queued", 2), run("run-owner", 1, "running")]),
      {},
    );
  }),
);

it.effect(
  "after a group run, the owner's turns in that conversation stay restricted, tools used or not",
  () =>
    Effect.gen(function* () {
      // The group run made no MCP call at all; the owner then starts two turns of their own.
      const quiet = { providerThreadId: quietThread };
      const later = [
        run("run-group", 1, "completed", {
          ...quiet,
          originBotDeliveryId: "delivery-1",
          botDeliveryId: "delivery-1",
          runtimeModeCeiling: "auto",
        }),
        run("run-owner-1", 2, "completed", quiet),
        run("run-owner-2", 3, "running", quiet),
      ];
      const { fwaiRun } = yield* fields(later, "session-quiet");
      assert.strictEqual(fwaiRun?.originBotDeliveryId, "delivery-1");
      assert.strictEqual(fwaiRun?.botDeliveryId, undefined, "the owner's run does not answer");
      assert.strictEqual(fwaiRun?.groupChat?.runtimeMode, "auto");
      // After a /clear, a credential issued once the group run ended is the owner's.
      const fresh = [
        groupRun("completed", 1),
        run("run-owner", 2, "running", { providerThreadId: otherThread, freshContext: true }),
      ];
      assert.deepStrictEqual(yield* fields(fresh, "session-2"), {});
    }),
);

it.effect("runs that cannot be read leave the caller restricted, below full access", () =>
  Effect.gen(function* () {
    const broken = {
      projections: Option.some({
        getThreadRecords: () => Effect.die(new Error("store gone")),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      sql: Option.none(),
    };
    const { fwaiRun } = yield* callerRunFields(broken, {
      thread: {
        threadId,
        providerSessionId: "session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      issuedAt,
    });
    assert.strictEqual(fwaiRun?.originBotDeliveryId, "unknown");
    assert.strictEqual(fwaiRun?.groupChat?.runtimeMode, "approval-required");
    assert.strictEqual(fwaiRun?.groupChat?.projectId, null);
  }),
);

it.effect("a collaborator's run names its account, so the gate keeps it off group tasks", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(
      yield* fields([run("run-collaborator", 1, "running", { actingAccountId: "mallory" })]),
      { fwaiRun: { actingAccountId: "mallory" } },
    );
    assert.deepStrictEqual(yield* fields([run("run-owner", 1, "running")]), {});
  }),
);

it.effect("a collaborator's run keeps its account while it waits and for its background work", () =>
  Effect.gen(function* () {
    // Waiting on an approval: not running, still the collaborator's.
    assert.deepStrictEqual(
      yield* fields([run("run-collaborator", 1, "waiting", { actingAccountId: "mallory" })]),
      { fwaiRun: { actingAccountId: "mallory" } },
    );
    // Its turn ended; a background task of its session calls in later.
    assert.deepStrictEqual(
      yield* fields([run("run-collaborator", 1, "completed", { actingAccountId: "mallory" })]),
      { fwaiRun: { actingAccountId: "mallory" } },
    );
  }),
);
