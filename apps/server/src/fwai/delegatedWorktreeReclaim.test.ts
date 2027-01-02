import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { McpSchema } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as ReclaimedSendGate from "../mcp/fwai/reclaimedSendGate.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  busyReason,
  DelegatedWorktreeReclaim,
  ownWorktree,
  reclaimedSendRefusal,
  reclaimTrigger,
  reclaimWorktree,
} from "./delegatedWorktreeReclaim.ts";

const NOW = DateTime.makeUnsafe(Date.parse("2026-12-16T12:00:00.000Z"));
const NOW_MS = DateTime.toEpochMillis(NOW);
const PARENT = ThreadId.make("thread-parent");
const CHILD = ThreadId.make("thread-child");

const shell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  id: CHILD,
  projectId: ProjectId.make("project-1"),
  title: "Child",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  worktreePath: "/worktrees/child",
  activeProviderThreadId: null,
  lineage: { rootThreadId: PARENT, parentThreadId: PARENT, relationshipToParent: "subagent" },
  forkedFrom: null,
  createdBy: "agent",
  creationSource: "mcp",
  activeRunId: null,
  latestVisibleMessage: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  lastVisitedAt: null,
  deletedAt: null,
  branch: "fwai/abcd1234",
  linkedPullRequest: null,
  status: "completed",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
  ...overrides,
});

const parentShell = shell({
  id: PARENT,
  worktreePath: null,
  branch: null,
  lineage: { rootThreadId: PARENT, parentThreadId: null, relationshipToParent: null },
});

const task = (overrides: Partial<OrchestrationV2Subagent> = {}): OrchestrationV2Subagent => ({
  id: NodeId.make("task-1"),
  threadId: PARENT,
  runId: RunId.make("run-parent"),
  parentNodeId: NodeId.make("node-parent"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: CHILD,
  nativeTaskRef: null,
  prompt: "implement it",
  title: null,
  model: null,
  completionDelivery: { state: "delivered", observedByRunId: null },
  status: "completed",
  result: "done",
  startedAt: NOW,
  completedAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const updated = (payload: OrchestrationV2Subagent): OrchestrationV2DomainEvent => ({
  id: EventId.make("event-1"),
  type: "subagent.updated",
  threadId: PARENT,
  nodeId: payload.id,
  occurredAt: NOW,
  payload,
});

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-reclaim-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const result = yield* (yield* GitVcsDriver.GitVcsDriver).execute({
    operation: "DelegatedWorktreeReclaim.test",
    cwd,
    args: [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
  });
  return result.stdout.trim();
});

/** A repository with a bare origin, and a delegate-style worktree on a pushed branch. */
const delegateWorktree = Effect.fn("test.delegateWorktree")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-reclaim-" }),
  );
  const origin = path.join(root, "origin.git");
  const repository = path.join(root, "repo");
  const worktree = path.join(root, "worktrees", "child");
  const branch = "fwai/abcd1234";
  yield* git(root, ["init", "--bare", "-b", "main", origin]);
  yield* git(root, ["init", "-b", "main", repository]);
  yield* fileSystem.writeFileString(path.join(repository, ".gitignore"), "node_modules/\n");
  yield* fileSystem.writeFileString(path.join(repository, "README.md"), "hello\n");
  yield* git(repository, ["add", "."]);
  yield* git(repository, ["commit", "-m", "initial"]);
  yield* git(repository, ["remote", "add", "origin", origin]);
  yield* git(repository, ["push", "origin", "main"]);
  yield* git(repository, ["worktree", "add", "-b", branch, worktree, "main"]);
  yield* fileSystem.writeFileString(path.join(worktree, "work.txt"), "the child's work\n");
  yield* git(worktree, ["add", "work.txt"]);
  yield* git(worktree, ["commit", "-m", "work"]);
  yield* git(worktree, ["push", "-u", "origin", branch]);
  // Ignored files never hold the work.
  yield* fileSystem.makeDirectory(path.join(worktree, "node_modules", "pkg"), { recursive: true });
  yield* fileSystem.writeFileString(path.join(worktree, "node_modules", "pkg", "index.js"), "1\n");
  return { repository, worktree, branch };
});

const branchExists = (repository: string, branch: string) =>
  git(repository, ["branch", "--list", branch]).pipe(Effect.map((listed) => listed !== ""));

describe("which delegated tasks are reclaimed", () => {
  it("reacts once a finished task's result has reached its parent", () => {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      for (const state of ["delivered", "acknowledged", "disposed"] as const) {
        const ended = task({ status, completionDelivery: { state, observedByRunId: null } });
        assert.equal(reclaimTrigger(updated(ended))?.childThreadId, CHILD, `${status} ${state}`);
      }
    }
    const waiting = task({ completionDelivery: { state: "pending", observedByRunId: null } });
    assert.isNull(reclaimTrigger(updated(waiting)));
    assert.isNull(reclaimTrigger(updated(task({ status: "running" }))));
    assert.isNull(reclaimTrigger(updated(task({ origin: "provider_native" }))));
  });

  it("only takes the child's own worktree from the owner's delegation", () => {
    assert.equal(
      ownWorktree({ child: shell(), parent: parentShell, startedByCollaborator: false }),
      "/worktrees/child",
    );
    const shared = shell({ worktreePath: "/worktrees/parent" });
    const sharingParent = shell({ ...parentShell, worktreePath: "/worktrees/parent" });
    assert.isNull(
      ownWorktree({ child: shared, parent: sharingParent, startedByCollaborator: false }),
    );
    assert.isNull(
      ownWorktree({ child: shell(), parent: parentShell, startedByCollaborator: true }),
    );
  });

  it("in another project, takes only the window task's own worktree, never that project's root", () => {
    const window = shell({
      ...parentShell,
      id: ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000001"),
      projectId: ProjectId.make("project-agent"),
      worktreePath: null,
    });
    const lineage = {
      rootThreadId: window.id,
      parentThreadId: window.id,
      relationshipToParent: "subagent" as const,
    };
    const inB = shell({ projectId: ProjectId.make("project-b"), lineage });
    assert.equal(
      ownWorktree({ child: inB, parent: window, startedByCollaborator: false }),
      "/worktrees/child",
    );
    // A shared task runs at project B's root: nothing of it is the task's own.
    assert.isNull(
      ownWorktree({
        child: shell({ ...inB, worktreePath: null }),
        parent: window,
        startedByCollaborator: false,
      }),
    );
  });

  it("keeps the worktree of a child that is still running, and says why", () => {
    const input = {
      others: [],
      now: NOW_MS,
      settings: DEFAULT_SERVER_SETTINGS,
      settleScriptPending: false,
      terminalOpen: false,
    };
    assert.isNull(busyReason({ ...input, child: shell() }));
    assert.equal(
      busyReason({
        ...input,
        child: shell({ activeRunId: RunId.make("run-child"), status: "running" }),
      }),
      "the child thread is still running",
    );
    assert.equal(
      busyReason({ ...input, child: shell(), terminalOpen: true }),
      "a terminal is open in it",
    );
    const user = shell({
      id: ThreadId.make("thread-user"),
      lineage: {
        rootThreadId: ThreadId.make("thread-user"),
        parentThreadId: null,
        relationshipToParent: null,
      },
    });
    assert.equal(
      busyReason({ ...input, child: shell(), others: [user] }),
      "another thread uses it (thread-user)",
    );
    const finishedGrandchild = shell({
      id: ThreadId.make("thread-grandchild"),
      lineage: { rootThreadId: PARENT, parentThreadId: CHILD, relationshipToParent: "subagent" },
    });
    assert.isNull(busyReason({ ...input, child: shell(), others: [finishedGrandchild] }));
  });
});

it.layer(layerTest)("reclaiming a delegated worktree in Git", (it) => {
  it.effect("removes a clean, pushed worktree and its branch after each way a task ends", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      for (const status of ["completed", "failed", "cancelled"] as const) {
        const { repository, worktree, branch } = yield* delegateWorktree();
        assert.isNotNull(reclaimTrigger(updated(task({ status }))));

        const outcome = yield* reclaimWorktree({ worktreePath: worktree, branches: [branch] });

        assert.deepEqual(outcome, {
          _tag: "Reclaimed",
          worktreePath: worktree,
          deletedBranches: [branch],
        });
        assert.isFalse(yield* fileSystem.exists(worktree), status);
        assert.isFalse(yield* branchExists(repository, branch), status);
        assert.notInclude(yield* git(repository, ["worktree", "list"]), worktree);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a worktree with anything that would be lost, and says why", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const change = Effect.fn("test.change")(function* (
        kind: "edit" | "untracked" | "unpushed",
        worktree: string,
      ) {
        if (kind === "edit") {
          return yield* fileSystem.writeFileString(path.join(worktree, "README.md"), "edited\n");
        }
        if (kind === "untracked") {
          return yield* fileSystem.writeFileString(path.join(worktree, "notes.txt"), "x\n");
        }
        for (const name of ["more.txt", "again.txt"]) {
          yield* fileSystem.writeFileString(path.join(worktree, name), `${name}\n`);
          yield* git(worktree, ["add", name]);
          yield* git(worktree, ["commit", "-m", name]);
        }
      });
      const keeps = Effect.fn("test.keeps")(function* (
        kind: "edit" | "untracked" | "unpushed",
        reason: string,
      ) {
        const { repository, worktree, branch } = yield* delegateWorktree();
        yield* change(kind, worktree);
        const outcome = yield* reclaimWorktree({ worktreePath: worktree, branches: [branch] });
        assert.deepEqual(outcome, { _tag: "Kept", worktreePath: worktree, reason });
        assert.isTrue(yield* fileSystem.exists(worktree), reason);
        assert.isTrue(yield* branchExists(repository, branch), reason);
      });

      yield* keeps("edit", "1 uncommitted change");
      yield* keeps("untracked", "1 untracked file");
      yield* keeps("unpushed", "2 commits not pushed");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a later send to the reclaimed child with the way on", () =>
    Effect.gen(function* () {
      const { repository, worktree, branch } = yield* delegateWorktree();
      const child = shell({ worktreePath: worktree, branch });
      assert.isNull(yield* reclaimedSendRefusal(child, repository));
      yield* reclaimWorktree({ worktreePath: worktree, branches: [branch] });
      const refusal = yield* reclaimedSendRefusal(child, repository);
      assert.include(refusal ?? "", "was removed after its delegated task ended");
      assert.include(refusal ?? "", 'isolation "worktree"');

      const context = yield* Effect.context<
        GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
      >();
      const service = DelegatedWorktreeReclaim.of({
        reclaim: () => Effect.succeed(null),
        keepWhile: () => Effect.void,
        sendRefusal: (threadId) =>
          threadId === CHILD
            ? reclaimedSendRefusal(child, repository).pipe(
                Effect.provide(context),
                Effect.orElseSucceed(() => null),
              )
            : Effect.succeed(null),
      });
      let forwarded = 0;
      const gated = ReclaimedSendGate.reclaimedSendGate(Option.some(service))({
        tool: new McpSchema.Tool({
          name: "t3_thread_send",
          inputSchema: { type: "object", properties: {} },
        }),
        annotations: Context.empty(),
        handle: (_payload: unknown) => {
          forwarded++;
          return Effect.succeed(new McpSchema.CallToolResult({ content: [] }));
        },
      });

      const refused = yield* gated.handle({ threadId: CHILD, message: "fix the review" });
      assert.isTrue("isError" in refused && refused.isError === true);
      assert.equal(forwarded, 0);
      assert.deepEqual("content" in refused ? refused.content : [], [
        { type: "text", text: refusal ?? "" },
      ]);
      yield* gated.handle({ threadId: ThreadId.make("thread-other"), message: "hi" });
      assert.equal(forwarded, 1);
    }).pipe(Effect.scoped),
  );
});
