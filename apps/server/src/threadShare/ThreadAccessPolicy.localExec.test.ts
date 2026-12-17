// fwai: what a collaborator may do with `run_on_local`: follow the cards and read the logs
// of a thread shared with them, never approve, stop, or choose the owner's computer.
import { assert, describe, it } from "@effect/vitest";
import {
  FwaiLocalDeviceId,
  FwaiLocalExecutionId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  ThreadId,
  ThreadShareId,
  WS_METHODS,
  type AuthAccountPrincipal,
  type ThreadShare,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { saveCard } from "../fwai/localExec/localExecStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "./ThreadAccessPolicy.ts";

const sharedThread = ThreadId.make("thread:shared");
const privateThread = ThreadId.make("thread:private");
const mac = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const bobShare: ThreadShare = {
  id: ThreadShareId.make("share:account:user-bob"),
  target: { kind: "account", id: "user-bob", label: "bob" },
  role: "collaborator",
  requireApproval: false,
  status: "active",
  grantedAt: "2026-11-11T00:00:00.000Z",
};
const bob: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: null,
  shareIds: [bobShare.id],
};
const owner: AuthAccountPrincipal = { accountId: "user-alice", organization: null };

// Only thread shares matter here: each thread is read with its shares and nothing else.
const projections = {
  getThreadRecords: (threadId: ThreadId) =>
    Effect.succeed({
      thread: {
        id: threadId,
        deletedAt: null,
        shares: threadId === sharedThread ? [bobShare] : [],
      },
      runs: [],
      messages: [],
    }),
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];

const layerPolicy = ThreadAccessPolicy.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(
    Layer.succeed(ProjectStore.ProjectStoreV2, {} as ProjectStore.ProjectStoreV2["Service"]),
  ),
  Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
);

const card = (executionId: string, threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    saveCard(sql, {
      executionId: FwaiLocalExecutionId.make(executionId),
      threadId,
      runId: RunId.make("run-1"),
      device: { deviceId: mac, name: "Studio Mac" },
      command: "ls",
      cwd: null,
      resolvedCwd: null,
      unsynced: false,
      status: "succeeded",
      approval: null,
      exitCode: 0,
      failure: null,
      outputTail: "",
      truncated: false,
      log: null,
      syncWarnings: [],
      createdAt: "2026-12-14T00:00:00.000Z",
      startedAt: null,
      finishedAt: "2026-12-14T00:00:01.000Z",
      durationMs: 1000,
    }),
  );

const allowed = (method: string, payload: unknown, principal: AuthAccountPrincipal = bob) =>
  Effect.flatMap(ThreadAccessPolicy.ThreadAccessPolicy, (policy) =>
    Effect.exit(policy.authorizeCall(principal, method, payload)),
  ).pipe(Effect.map(Exit.isSuccess));

describe("run_on_local cards for collaborators", () => {
  it.effect("follow and read the logs of a shared thread's cards, not a private one's", () =>
    Effect.gen(function* () {
      yield* card("exec-shared", sharedThread);
      yield* card("exec-private", privateThread);
      for (const method of [WS_METHODS.localExecCardsList, WS_METHODS.localExecCardsSubscribe]) {
        assert.isTrue(yield* allowed(method, { threadId: sharedThread }));
        assert.isFalse(yield* allowed(method, { threadId: privateThread }));
      }
      assert.isTrue(yield* allowed(WS_METHODS.localExecReadLog, { executionId: "exec-shared" }));
      assert.isFalse(yield* allowed(WS_METHODS.localExecReadLog, { executionId: "exec-private" }));
      assert.isFalse(yield* allowed(WS_METHODS.localExecReadLog, { executionId: "exec-missing" }));
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("never approve, stop or list the owner's pending approvals", () =>
    Effect.gen(function* () {
      yield* card("exec-shared", sharedThread);
      for (const [method, payload] of [
        [WS_METHODS.localExecDecide, { executionId: "exec-shared", decision: "approve" }],
        [WS_METHODS.localExecAbort, { executionId: "exec-shared" }],
        [WS_METHODS.localExecPendingApprovals, {}],
      ] as const) {
        assert.isFalse(yield* allowed(method, { ...payload, threadId: sharedThread }));
        assert.isTrue(yield* allowed(method, payload, owner));
      }
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("never choose which of the owner's computers runs the thread's commands", () =>
    Effect.gen(function* () {
      const dispatch = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
      assert.isTrue(yield* allowed(dispatch, { type: "message.dispatch", threadId: sharedThread }));
      assert.isFalse(
        yield* allowed(dispatch, {
          type: "message.dispatch",
          threadId: sharedThread,
          localTarget: mac,
        }),
      );
      for (const fwaiLocalTarget of [mac, null]) {
        assert.isFalse(
          yield* allowed(dispatch, {
            type: "thread.metadata.update",
            threadId: sharedThread,
            fwaiLocalTarget,
          }),
        );
        assert.isTrue(
          yield* allowed(
            dispatch,
            { type: "thread.metadata.update", threadId: sharedThread, fwaiLocalTarget },
            owner,
          ),
        );
      }
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("never start a thread on one of the owner's computers", () =>
    Effect.gen(function* () {
      const first = { text: "Go", attachments: [], localTarget: mac };
      const launch = { projectId: "project-1", threadId: sharedThread, initialMessage: first };
      assert.isFalse(yield* allowed(ORCHESTRATION_V2_WS_METHODS.launchThread, launch));
      assert.isTrue(yield* allowed(ORCHESTRATION_V2_WS_METHODS.launchThread, launch, owner));
      assert.isFalse(
        yield* allowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "thread.create",
          threadId: sharedThread,
          initialMessage: first,
        }),
      );
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("never serve a computer, report for one, or list the owner's computers", () =>
    Effect.gen(function* () {
      for (const [method, payload] of [
        [WS_METHODS.localExecServe, { device: {}, status: {} }],
        [WS_METHODS.localExecReport, { type: "finished", executionId: "exec-shared" }],
        [WS_METHODS.localExecUpdateStatus, { enabled: true, syncedFolders: [] }],
        [WS_METHODS.localExecDevicesList, {}],
        [WS_METHODS.localExecDevicesSubscribe, {}],
      ] as const) {
        assert.isFalse(yield* allowed(method, { ...payload, threadId: sharedThread }));
        assert.isTrue(yield* allowed(method, payload, owner));
      }
    }).pipe(Effect.provide(layerPolicy)),
  );
});
