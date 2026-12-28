import { assert, describe, it } from "@effect/vitest";
import {
  FWAI_PLUGIN_WS_METHODS,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  ThreadShareId,
  WS_METHODS,
  type AuthAccountPrincipal,
  type OrchestrationV2ShellStreamItem,
  type ThreadShare,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "./ThreadAccessPolicy.ts";

const share = (overrides: Partial<ThreadShare> & Pick<ThreadShare, "target">): ThreadShare => ({
  id: ThreadShareId.make(`share:${overrides.target.kind}:${overrides.target.id}`),
  role: "collaborator",
  requireApproval: true,
  status: "active",
  grantedAt: "2026-11-11T00:00:00.000Z",
  ...overrides,
});
const bob: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: { id: "org-1", role: "member", projectIds: ["prj-a"] },
  shareIds: [ThreadShareId.make("share:any")],
};
const owner: AuthAccountPrincipal = { accountId: "user-alice", organization: null };

describe("threadAccessFor", () => {
  it("keeps the owner's own sessions unrestricted", () => {
    assert.equal(ThreadAccessPolicy.threadAccessFor(undefined, { shares: [] }), "owner");
    assert.equal(ThreadAccessPolicy.threadAccessFor(owner, { shares: [] }), "owner");
  });

  it("matches a share by account, project or organization, and only while active", () => {
    const access = (shares: ReadonlyArray<ThreadShare>) =>
      ThreadAccessPolicy.threadAccessFor(bob, { shares, deletedAt: null });
    assert.equal(
      access([share({ target: { kind: "account", id: "user-bob", label: "bob" } })]),
      "collaborator",
    );
    assert.equal(
      access([share({ target: { kind: "project", id: "prj-a", label: "A" }, role: "viewer" })]),
      "viewer",
    );
    assert.equal(
      access([share({ target: { kind: "organization", id: "org-1", label: "Org" } })]),
      "collaborator",
    );
    assert.isNull(access([share({ target: { kind: "project", id: "prj-b", label: "B" } })]));
    assert.isNull(
      access([share({ target: { kind: "account", id: "user-carol", label: "carol" } })]),
    );
    assert.isNull(
      access([
        share({
          target: { kind: "organization", id: "org-1", label: "Org" },
          status: "pending_approval",
        }),
      ]),
    );
    assert.isNull(
      ThreadAccessPolicy.threadAccessFor(bob, {
        shares: [share({ target: { kind: "account", id: "user-bob", label: "bob" } })],
        deletedAt: "2026-11-11T00:00:00.000Z",
      }),
    );
  });

  it("lets the share granting the most decide whether the owner must approve", () => {
    const shares = [
      share({ target: { kind: "account", id: "user-bob", label: "bob" }, requireApproval: false }),
      share({ target: { kind: "project", id: "prj-a", label: "A" }, requireApproval: true }),
    ];
    assert.isFalse(ThreadAccessPolicy.collaboratorRunNeedsApproval(bob, shares));
    assert.isTrue(ThreadAccessPolicy.collaboratorRunNeedsApproval(bob, shares.slice(1)));
    const viewerWithoutApproval = share({
      target: { kind: "organization", id: "org-1", label: "Org" },
      role: "viewer",
      requireApproval: false,
    });
    assert.isTrue(
      ThreadAccessPolicy.collaboratorRunNeedsApproval(bob, [viewerWithoutApproval, shares[1]!]),
      "a viewer share cannot loosen a collaborator share",
    );
  });
});

const sharedThread = ThreadId.make("thread:shared");
const viewedThread = ThreadId.make("thread:viewed");
const privateThread = ThreadId.make("thread:private");
const trustedThread = ThreadId.make("thread:trusted");
const fullAccessThread = ThreadId.make("thread:full-access");
const goneThread = ThreadId.make("thread:gone");
const badModeThread = ThreadId.make("thread:bad-mode");
const modeByThread = new Map<string, string>([
  [fullAccessThread, "full-access"],
  [badModeThread, "turbo"],
]);
const sharesByThread = new Map<string, ReadonlyArray<ThreadShare>>([
  [sharedThread, [share({ target: { kind: "account", id: "user-bob", label: "bob" } })]],
  [viewedThread, [share({ target: { kind: "project", id: "prj-a", label: "A" }, role: "viewer" })]],
  [privateThread, []],
  [
    trustedThread,
    [
      share({
        target: { kind: "account", id: "user-bob", label: "bob" },
        requireApproval: false,
      }),
    ],
  ],
  [fullAccessThread, [share({ target: { kind: "account", id: "user-bob", label: "bob" } })]],
  [badModeThread, [share({ target: { kind: "account", id: "user-bob", label: "bob" } })]],
]);
// run:bob was started by bob's message, run:owner by the owner's.
const runs = [
  { id: "run:bob", userMessageId: "message:bob" },
  { id: "run:owner", userMessageId: "message:owner" },
];
const messages = [{ id: "message:bob", authorAccountId: "user-bob" }, { id: "message:owner" }];
// Each request's kind and the run of the node that asked it.
const runtimeRequests = new Map<string, { readonly kind: string; readonly runId: string | null }>([
  ["request:question", { kind: "user_input", runId: "run:bob" }],
  ["request:command", { kind: "command", runId: "run:bob" }],
  ["request:auth", { kind: "auth_refresh", runId: "run:bob" }],
  ["request:owner-approval", { kind: "mcp-elicitation", runId: "run:bob" }],
  ["request:owner-question", { kind: "user_input", runId: "run:owner" }],
  ["request:owner-command", { kind: "command", runId: "run:owner" }],
  ["request:no-run", { kind: "user_input", runId: null }],
]);
const layerPolicy = ThreadAccessPolicy.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(
    Layer.mock(ProjectStore.ProjectStoreV2)({
      getShell: ((projectId: string) =>
        Effect.succeedSome({ id: projectId, scripts: [{ id: "dev" }] })) as never,
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadRecords: ((
        threadId: ThreadId,
        _fields: ReadonlyArray<string>,
        filter?: { readonly runIds?: ReadonlyArray<string>; messageIds?: ReadonlyArray<string> },
      ) =>
        threadId === goneThread
          ? Effect.fail("missing" as const)
          : Effect.succeed({
              thread: {
                id: threadId,
                deletedAt: null,
                runtimeMode: modeByThread.get(threadId) ?? "auto",
                shares: sharesByThread.get(threadId) ?? [],
              },
              runs: runs.filter((run) => filter?.runIds?.includes(run.id) ?? true),
              messages: messages.filter(
                (message) => filter?.messageIds?.includes(message.id) ?? true,
              ),
            })) as never,
      getRuntimeResponseContext: ((_threadId: ThreadId, requestId: string) => {
        const request = runtimeRequests.get(requestId);
        return Effect.succeed(
          request === undefined
            ? { request: undefined, node: undefined, item: undefined, session: undefined }
            : {
                request: { id: requestId, kind: request.kind, nodeId: "node", status: "pending" },
                node: { id: "node", runId: request.runId },
                item: undefined,
                session: undefined,
              },
        );
      }) as never,
    }),
  ),
);

describe("ThreadAccessPolicy.authorizeCall", () => {
  const allowed = (method: string, payload: unknown, principal: AuthAccountPrincipal = bob) =>
    Effect.flatMap(ThreadAccessPolicy.ThreadAccessPolicy, (policy) =>
      Effect.exit(policy.authorizeCall(principal, method, payload)),
    ).pipe(Effect.map(Exit.isSuccess));

  it.effect("keeps a collaborator inside threads shared with them", () =>
    Effect.gen(function* () {
      const dispatch = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
      assert.isTrue(yield* allowed(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {}));
      assert.isTrue(
        yield* allowed(ORCHESTRATION_V2_WS_METHODS.subscribeThread, { threadId: viewedThread }),
      );
      assert.isFalse(
        yield* allowed(ORCHESTRATION_V2_WS_METHODS.subscribeThread, { threadId: privateThread }),
      );
      assert.isTrue(yield* allowed(dispatch, { type: "message.dispatch", threadId: sharedThread }));
      assert.isFalse(
        yield* allowed(dispatch, { type: "message.dispatch", threadId: viewedThread }),
      );
      assert.isFalse(yield* allowed(dispatch, { type: "thread.settle", threadId: sharedThread }));
      assert.isFalse(yield* allowed(WS_METHODS.threadShareGrant, { threadId: sharedThread }));
      assert.isFalse(yield* allowed(WS_METHODS.personalAgentEnableAutomatically, {}));
      assert.isFalse(yield* allowed(WS_METHODS.terminalOpen, { threadId: sharedThread }));
      assert.isTrue(yield* allowed(WS_METHODS.terminalOpen, { threadId: sharedThread }, owner));
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect(
    "lets a collaborator answer questions, and approvals only when their share skips the owner",
    () =>
      Effect.gen(function* () {
        const dispatch = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
        const respond = (threadId: ThreadId, requestId: string, principal = bob) =>
          allowed(
            dispatch,
            { type: "runtime-request.respond", threadId, requestId, decision: "accept" },
            principal,
          );
        assert.isTrue(yield* respond(sharedThread, "request:question"));
        assert.isTrue(
          yield* allowed(dispatch, {
            type: "thread.user-input.dismiss",
            threadId: sharedThread,
            requestId: "request:question",
          }),
        );
        assert.isFalse(
          yield* respond(sharedThread, "request:command"),
          "the owner approves when the share asks for it",
        );
        assert.isTrue(yield* respond(trustedThread, "request:command"));
        assert.isFalse(yield* respond(trustedThread, "request:auth"));
        assert.isFalse(yield* respond(trustedThread, "request:missing"));
        assert.isFalse(yield* respond(viewedThread, "request:question"), "viewers only read");
        assert.isTrue(yield* respond(privateThread, "request:command", owner));
      }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("answers only requests of runs the collaborator started", () =>
    Effect.gen(function* () {
      const respond = (requestId: string) =>
        allowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "runtime-request.respond",
          threadId: trustedThread,
          requestId,
          decision: "accept",
        });
      assert.isTrue(yield* respond("request:question"));
      assert.isTrue(yield* respond("request:command"));
      assert.isFalse(yield* respond("request:owner-question"), "the owner's run asks the owner");
      assert.isFalse(yield* respond("request:owner-command"));
      assert.isFalse(yield* respond("request:no-run"), "a request with no run is the owner's");
      assert.isFalse(
        yield* allowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "thread.user-input.dismiss",
          threadId: trustedThread,
          requestId: "request:owner-question",
        }),
      );
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("keeps cloud sync's desktop channel to the owner", () =>
    Effect.gen(function* () {
      for (const method of [WS_METHODS.fwaiSyncServe, WS_METHODS.fwaiSyncReportFlush]) {
        assert.isFalse(yield* allowed(method, { threadId: sharedThread, bindings: [] }));
        assert.isTrue(yield* allowed(method, { bindings: [] }, owner));
      }
    }).pipe(Effect.provide(layerPolicy)),
  );
});

describe("ThreadAccessPolicy.authorizeCall for the vault", () => {
  const allowed = (method: string, payload: unknown, principal: AuthAccountPrincipal) =>
    Effect.flatMap(ThreadAccessPolicy.ThreadAccessPolicy, (policy) =>
      Effect.exit(policy.authorizeCall(principal, method, payload)),
    ).pipe(Effect.map(Exit.isSuccess));
  // A link peer's task reaches the environment as an account with no shares of its own.
  const linkPeer: AuthAccountPrincipal = {
    accountId: "user-peer",
    organization: null,
    shareIds: [],
  };
  const calls = [
    [WS_METHODS.vaultList, {}],
    [WS_METHODS.vaultCreate, { name: "GitHub", kind: "password", domains: [], scope: "global" }],
    [WS_METHODS.vaultUpdate, { id: "entry-1" }],
    [WS_METHODS.vaultDelete, { id: "entry-1" }],
    [WS_METHODS.vaultMatchesForRequest, { threadId: sharedThread, turnItemId: "item-1" }],
    [WS_METHODS.vaultUsePreviousVersion, { id: "entry-1" }],
    [WS_METHODS.vaultSyncStatus, {}],
    [WS_METHODS.vaultSyncJoin, {}],
    [WS_METHODS.vaultSyncLeave, {}],
    [WS_METHODS.vaultSyncTurnOff, {}],
    [WS_METHODS.vaultSyncRotate, {}],
    [WS_METHODS.vaultSyncRevoke, { environmentId: "env-other" }],
    // Secret cards and vault approvals, even in a collaborator's own run, are the owner's.
    [
      WS_METHODS.secretsAnswerRequest,
      { threadId: sharedThread, turnItemId: "item-1", answer: { type: "decline" } },
    ],
    [
      WS_METHODS.secretsAnswerVaultApproval,
      { threadId: sharedThread, turnItemId: "item-1", decision: "allow" },
    ],
  ] as const;

  it.effect("refuses collaborators and link peers, even in a thread shared with them", () =>
    Effect.gen(function* () {
      for (const [method, payload] of calls) {
        assert.isFalse(yield* allowed(method, payload, bob), method);
        assert.isFalse(yield* allowed(method, payload, linkPeer), method);
        assert.isTrue(yield* allowed(method, payload, owner), method);
      }
    }).pipe(Effect.provide(layerPolicy)),
  );
});

describe("ThreadAccessPolicy.authorizeCall for a collaborator's own work", () => {
  const allowed = (method: string, payload: unknown, principal: AuthAccountPrincipal = bob) =>
    Effect.flatMap(ThreadAccessPolicy.ThreadAccessPolicy, (policy) =>
      Effect.exit(policy.authorizeCall(principal, method, payload)),
    ).pipe(Effect.map(Exit.isSuccess));
  const dispatch = (payload: Record<string, unknown>, principal?: AuthAccountPrincipal) =>
    allowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, payload, principal);

  it.effect("lets a collaborator stop, edit and retry only the runs they started", () =>
    Effect.gen(function* () {
      const own = { threadId: sharedThread, runId: "run:bob" };
      const owners = { threadId: sharedThread, runId: "run:owner" };
      for (const type of [
        "run.interrupt",
        "queued-run.cancel",
        "queued-run.edit",
        "queued-run.start",
        "prepared-run.retry",
      ]) {
        assert.isTrue(yield* dispatch({ type, ...own }), type);
        assert.isFalse(yield* dispatch({ type, ...owners }), type);
      }
      assert.isFalse(
        yield* dispatch({ type: "run.interrupt", ...own, holdQueue: true }),
        "holding the queue would hold everyone's messages",
      );
      assert.isTrue(
        yield* dispatch({
          type: "queued-message.promote-to-steer",
          threadId: sharedThread,
          queuedRunId: "run:bob",
          targetRunId: "run:bob",
        }),
      );
      assert.isFalse(
        yield* dispatch({
          type: "queued-message.promote-to-steer",
          threadId: sharedThread,
          queuedRunId: "run:bob",
          targetRunId: "run:owner",
        }),
      );
      assert.isFalse(
        yield* dispatch({ type: "run.interrupt", threadId: viewedThread, runId: "run:bob" }),
      );
      assert.isFalse(yield* dispatch({ type: "queue.resume", threadId: sharedThread }));
      assert.isFalse(yield* dispatch({ type: "queued-run.reorder", ...own, beforeRunId: null }));
      assert.isFalse(yield* dispatch({ type: "thread.stop", threadId: sharedThread }));
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("lets a collaborator tighten a thread's run mode, never loosen it", () =>
    Effect.gen(function* () {
      const mode = (threadId: ThreadId, runtimeMode: string, principal = bob) =>
        allowed(
          ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
          { type: "thread.runtime-mode.set", threadId, runtimeMode },
          principal,
        );
      assert.isTrue(
        yield* dispatch({
          type: "thread.interaction-mode.set",
          threadId: sharedThread,
          interactionMode: "default",
        }),
      );
      assert.isTrue(yield* mode(sharedThread, "approval-required"));
      assert.isFalse(
        yield* mode(sharedThread, "auto"),
        "a share that asks for approval caps the mode at approval-required",
      );
      assert.isFalse(yield* mode(sharedThread, "full-access"));
      assert.isTrue(yield* mode(fullAccessThread, "approval-required"));
      assert.isFalse(yield* mode(fullAccessThread, "auto"), "the share caps a full-access thread");
      assert.isFalse(yield* mode(sharedThread, "turbo"), "an unknown mode is refused");
      assert.isFalse(yield* mode(badModeThread, "approval-required"), "an unknown current mode");
      // A share that skips approvals caps nothing, yet still cannot raise the thread's mode.
      assert.isTrue(yield* mode(trustedThread, "auto-accept-edits"));
      assert.isFalse(yield* mode(trustedThread, "full-access"));
      assert.isTrue(yield* mode(trustedThread, "full-access", owner));
      assert.isFalse(yield* mode(goneThread, "approval-required"), "an unreadable thread");
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("lets a collaborator upload attachments and load the thread's images only", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* allowed(WS_METHODS.attachmentsCreateUploadUrl, { name: "a.png" }));
      assert.isTrue(
        yield* allowed(WS_METHODS.assetsPersistChatAttachments, { threadId: sharedThread }),
      );
      assert.isFalse(
        yield* allowed(WS_METHODS.assetsPersistChatAttachments, { threadId: viewedThread }),
      );
      assert.isFalse(yield* allowed(WS_METHODS.attachmentsDelete, { attachmentId: "a" }));
      const asset = (resource: Record<string, unknown>) =>
        allowed(WS_METHODS.assetsCreateUrl, { resource });
      assert.isTrue(yield* asset({ _tag: "attachment", attachmentId: "a" }));
      assert.isTrue(yield* asset({ _tag: "tool-output-image", threadId: viewedThread }));
      assert.isFalse(yield* asset({ _tag: "tool-output-image", threadId: privateThread }));
      assert.isFalse(yield* asset({ _tag: "workspace-file", threadId: sharedThread, path: "a" }));
      assert.isTrue(yield* allowed(WS_METHODS.serverProbe, {}));
    }).pipe(Effect.provide(layerPolicy)),
  );
});

describe("ThreadAccessPolicy.runCeiling", () => {
  it.effect("holds a collaborator's runs to approval when their share asks for it", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      assert.equal(yield* policy.runCeiling(bob, sharedThread), "approval-required");
      assert.isNull(yield* policy.runCeiling(bob, viewedThread));
      assert.isNull(yield* policy.runCeiling(owner, sharedThread));
    }).pipe(Effect.provide(layerPolicy)),
  );
});

describe("ThreadAccessPolicy.filterShell", () => {
  it.effect("sends only shared threads and their projects, and removes a thread on revoke", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      const thread = (id: ThreadId, projectId: string) => ({ id, projectId }) as never;
      const project = (id: string) => ({ id, scripts: [{ id: "dev" }] }) as never;
      const items: ReadonlyArray<OrchestrationV2ShellStreamItem> = [
        {
          kind: "snapshot",
          snapshot: {
            snapshotSequence: 1,
            threads: [thread(sharedThread, "p1"), thread(privateThread, "p2")],
            archivedThreads: [thread(privateThread, "p2")],
            projects: [project("p1"), project("p2")],
            olderSettled: { before: "2026-01-01T00:00:00.000Z", asOfSequence: 1, counts: [] },
            fwaiOlderSettledAutomations: {
              before: "2026-01-01T00:00:00.000Z",
              asOfSequence: 1,
              counts: [{ projectId: "p2", count: 3 }],
            },
          } as never,
        },
        {
          kind: "thread.updated",
          sequence: 2,
          location: "active",
          thread: thread(privateThread, "p2"),
        },
      ];
      const revoked = {
        kind: "thread.updated" as const,
        sequence: 3,
        location: "active" as const,
        thread: thread(sharedThread, "p1"),
      };
      const first = yield* Stream.runCollect(policy.filterShell(bob, Stream.fromIterable(items)));
      const [snapshot, ...rest] = Array.from(first);
      assert.equal(snapshot?.kind, "snapshot");
      if (snapshot?.kind === "snapshot") {
        assert.deepEqual(
          snapshot.snapshot.threads.map((item) => item.id),
          [sharedThread],
        );
        assert.deepEqual(snapshot.snapshot.archivedThreads, []);
        assert.deepEqual(
          snapshot.snapshot.projects.map((item) => ({ id: item.id, scripts: item.scripts.length })),
          [{ id: "p1", scripts: 0 }],
        );
        assert.deepEqual(
          ["olderSettled" in snapshot.snapshot, "fwaiOlderSettledAutomations" in snapshot.snapshot],
          [false, false],
          "a collaborator never pages older settled threads or the Automations lane",
        );
      }
      assert.deepEqual(rest, [], "an update to a thread never shared is not sent");

      const afterRevoke = yield* Stream.runCollect(
        policy.filterShell(
          bob,
          Stream.fromIterable(items.slice(0, 1)).pipe(
            Stream.concat(
              Stream.fromEffect(Effect.sync(() => sharesByThread.set(sharedThread, []))).pipe(
                Stream.drain,
              ),
            ),
            Stream.concat(Stream.make(revoked)),
          ),
        ),
      );
      assert.deepEqual(Array.from(afterRevoke).at(-1), {
        kind: "thread.removed",
        sequence: 3,
        location: "active",
        threadId: sharedThread,
      });
    }).pipe(Effect.provide(layerPolicy)),
  );
});

describe("ThreadAccessPolicy.filterShell on resume", () => {
  it.effect(
    "sends a shared thread's project before the thread after a projects-only snapshot",
    () =>
      Effect.gen(function* () {
        const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
        sharesByThread.set(sharedThread, [
          share({ target: { kind: "account", id: "user-bob", label: "bob" } }),
        ]);
        const items: ReadonlyArray<OrchestrationV2ShellStreamItem> = [
          {
            kind: "snapshot",
            snapshot: {
              snapshotSequence: 1,
              threads: [],
              archivedThreads: [],
              projects: [],
            } as never,
            resolvedRepositoryIdentityRoots: [],
          },
          {
            kind: "thread.updated",
            sequence: 2,
            location: "active",
            thread: { id: sharedThread, projectId: "p1" } as never,
          },
        ];
        const out = Array.from(
          yield* Stream.runCollect(policy.filterShell(bob, Stream.fromIterable(items))),
        );
        assert.deepEqual(
          out.map((item) => item.kind),
          ["snapshot", "project.updated", "thread.updated"],
        );
        const project = out[1];
        assert.deepEqual(
          project?.kind === "project.updated"
            ? { id: project.project.id, scripts: project.project.scripts.length }
            : null,
          { id: "p1", scripts: 0 },
        );
      }).pipe(Effect.provide(layerPolicy)),
  );

  // Compact shells send thread.patched over a shell the client already holds.
  it.effect(
    "passes a shared thread's patch, drops others, and reloads for a patch it cannot apply",
    () =>
      Effect.gen(function* () {
        const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
        sharesByThread.set(sharedThread, [
          share({ target: { kind: "account", id: "user-bob", label: "bob" } }),
        ]);
        const snapshot = (threads: ReadonlyArray<ThreadId>): OrchestrationV2ShellStreamItem => ({
          kind: "snapshot",
          snapshot: {
            snapshotSequence: 1,
            threads: threads.map((id) => ({ id, projectId: "p1" })),
            archivedThreads: [],
            projects: [{ id: "p1", scripts: [] }],
          } as never,
        });
        const patched = (threadId: ThreadId, sequence: number): OrchestrationV2ShellStreamItem => ({
          kind: "thread.patched",
          sequence,
          location: "active",
          threadId,
          patch: { title: "renamed" },
        });
        const run = (items: ReadonlyArray<OrchestrationV2ShellStreamItem>) =>
          Stream.runCollect(policy.filterShell(bob, Stream.fromIterable(items))).pipe(
            Effect.map((out) => Array.from(out).slice(1)),
          );
        assert.deepEqual(
          yield* run([
            snapshot([sharedThread, privateThread]),
            patched(sharedThread, 2),
            patched(privateThread, 3),
            { kind: "cursor", sequence: 4 },
          ]),
          [patched(sharedThread, 2), { kind: "cursor", sequence: 4 }],
        );
        assert.deepEqual(yield* run([snapshot([]), patched(sharedThread, 2)]), [
          { kind: "snapshot-required" },
        ]);
      }).pipe(Effect.provide(layerPolicy)),
  );

  // Below upstream's pruned boundary a shell resume answers with snapshot-required; the client
  // then subscribes again from scratch, which this filter sees as a snapshot.
  it.effect("passes snapshot-required through to a collaborator", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      const out = Array.from(
        yield* Stream.runCollect(
          policy.filterShell(bob, Stream.make({ kind: "snapshot-required" as const })),
        ),
      );
      assert.deepEqual(out, [{ kind: "snapshot-required" }]);
    }).pipe(Effect.provide(layerPolicy)),
  );
});

describe("ThreadAccessPolicy.authorizeCall for group chat runs (#243)", () => {
  // trustedThread lets bob answer approvals, but its running run was started from a group chat.
  const layerGroupRun = ThreadAccessPolicy.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(Layer.mock(ProjectStore.ProjectStoreV2)({})),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadRecords: ((threadId: ThreadId) =>
          Effect.succeed({
            thread: {
              id: threadId,
              deletedAt: null,
              runtimeMode: "auto",
              shares: sharesByThread.get(threadId) ?? [],
            },
            runs:
              threadId === trustedThread
                ? [
                    { id: "run:group", status: "waiting", originBotDeliveryId: "delivery-1" },
                    ...runs,
                  ]
                : runs,
            messages,
          })) as never,
        getRuntimeResponseContext: ((_threadId: ThreadId, requestId: string) =>
          Effect.succeed({
            request: {
              id: requestId,
              kind: runtimeRequests.get(requestId)?.kind,
              nodeId: "node",
              status: "pending",
            },
            node: { id: "node", runId: "run:bob" },
            item: undefined,
            session: undefined,
          })) as never,
      }),
    ),
  );
  const respond = (threadId: ThreadId, requestId: string, principal: AuthAccountPrincipal) =>
    Effect.flatMap(ThreadAccessPolicy.ThreadAccessPolicy, (policy) =>
      Effect.exit(
        policy.authorizeCall(principal, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "runtime-request.respond",
          threadId,
          requestId,
          decision: "accept",
        }),
      ),
    ).pipe(Effect.map(Exit.isSuccess));

  it.effect(
    "only the owner answers what a group chat run asks, even a collaborator trusted with approvals",
    () =>
      Effect.gen(function* () {
        assert.isFalse(yield* respond(trustedThread, "request:command", bob));
        assert.isFalse(yield* respond(trustedThread, "request:question", bob));
        // What a group run asks its bot's owner before a tool off the group list.
        assert.isFalse(yield* respond(trustedThread, "request:owner-approval", bob));
        assert.isTrue(yield* respond(trustedThread, "request:command", owner));
        assert.isTrue(yield* respond(trustedThread, "request:owner-approval", owner));
        assert.isTrue(
          yield* respond(sharedThread, "request:question", bob),
          "other threads as before",
        );
      }).pipe(Effect.provide(layerGroupRun)),
  );
});

describe("ThreadAccessPolicy.filterShell and group AIs", () => {
  it.effect("never tells a collaborator that a shared thread was a group AI's", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      const thread = { id: viewedThread, projectId: "prj-a", fwaiGroupBot: "retired" } as never;
      const sent = yield* Stream.runCollect(
        policy.filterShell(
          bob,
          Stream.make(
            {
              kind: "snapshot",
              snapshot: { snapshotSequence: 1, threads: [thread], projects: [] } as never,
            },
            { kind: "thread.updated", sequence: 2, location: "active", thread },
            {
              kind: "thread.patched",
              sequence: 3,
              location: "active",
              threadId: viewedThread,
              patch: { fwaiGroupBot: "retired" },
            } as never,
          ),
        ),
      );
      const shells = Array.from(sent).flatMap((item): ReadonlyArray<object> =>
        item.kind === "snapshot"
          ? item.snapshot.threads
          : item.kind === "thread.updated"
            ? [item.thread]
            : item.kind === "thread.patched"
              ? [item.patch]
              : [],
      );
      assert.lengthOf(shells, 3);
      for (const shell of shells) assert.notProperty(shell, "fwaiGroupBot");
    }).pipe(Effect.provide(layerPolicy)),
  );
});

// Plugins run in the owner's clients with the owner's grants: no plugin RPC and no plugin document
// URL is a collaborator's, whatever thread the payload names.
describe("ThreadAccessPolicy plugins", () => {
  const allowed = (method: string, payload: unknown, principal: AuthAccountPrincipal) =>
    Effect.flatMap(ThreadAccessPolicy.ThreadAccessPolicy, (policy) =>
      Effect.exit(policy.authorizeCall(principal, method, payload)),
    ).pipe(Effect.map(Exit.isSuccess));

  it.effect("refuses every plugin RPC to a collaborator, even naming a shared thread", () =>
    Effect.gen(function* () {
      for (const method of Object.values(FWAI_PLUGIN_WS_METHODS)) {
        const payload = { pluginId: "board", threadId: sharedThread, op: { _tag: "threads.list" } };
        assert.isFalse(yield* allowed(method, payload, bob), method);
        assert.isTrue(yield* allowed(method, payload, owner), method);
      }
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("refuses a collaborator a plugin document URL", () =>
    Effect.gen(function* () {
      const resource = {
        _tag: "fwai-plugin",
        pluginId: "board",
        contentRevision: "a".repeat(64),
        mcpAppDocumentId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
        threadId: sharedThread,
      };
      assert.isFalse(yield* allowed(WS_METHODS.assetsCreateUrl, { resource }, bob));
      assert.isTrue(yield* allowed(WS_METHODS.assetsCreateUrl, { resource }, owner));
    }).pipe(Effect.provide(layerPolicy)),
  );
});
