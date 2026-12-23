import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  FwaiPullRequestReviewFields,
  GitRefName,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type PullRequestAction,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestFileViewed,
  type PullRequestReaction,
  type PullRequestReactionContent,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../testkit/PullRequestFixtures.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../../pullRequest/PullRequestReviewGuideService.ts";
import type * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "../toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "../toolkits/pullRequests/tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const thread: PullRequestTestThread = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Thread",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: "/workspace/worktree",
  pullRequests: [],
  branchPullRequest: {
    projectId: PROJECT_ID,
    repository: "t3tools/t3code",
    number: 42,
    url: "https://github.com/t3tools/t3code/pull/42",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  latestUserMessageAt: "2026-08-20T00:00:00.000Z",
};

const detail = (autoMergeEnabled: boolean): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: ["merge", "enable-auto-merge", "disable-auto-merge"],
    mergeMethods: ["merge", "squash", "rebase"],
    search: true,
    review: {
      inlineComment: true,
      reply: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"],
    },
    reviewers: { request: true, listCandidates: true },
  },
  viewerPermissions: {
    actions: ["merge", "enable-auto-merge", "disable-auto-merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
    requestReviewers: true,
  },
  projectId: PROJECT_ID,
  projectTitle: "Project",
  workspaceRoot: "/workspace/project",
  repository: "t3tools/t3code",
  number: 42,
  title: "Add tools",
  body: "Adds tools.",
  url: "https://github.com/t3tools/t3code/pull/42",
  state: "open",
  isDraft: false,
  author: null,
  headBranch: GitRefName.make("tools"),
  baseBranch: GitRefName.make("main"),
  headSha: "abc123",
  mergeability: "mergeable",
  autoMergeEnabled,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  mergedAt: null,
  closedAt: null,
  labels: [],
  reviewers: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  checks: [],
});

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["pull-requests"]),
  issuedAt: 1,
};

const layerBaseSupport = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-fwai-prs-",
  name: "mcp-fwai-pull-requests",
  environmentDescriptor: {
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: false },
  },
});

const makeHarness = Effect.fn("makeFwaiPullRequestsHarness")(function* (
  pullRequests: Partial<PullRequestService.PullRequestService["Service"]>,
) {
  const realProjects = yield* ProjectService.ProjectService;
  const realOrchestrator = yield* Orchestrator.OrchestratorV2;
  const realThreads = yield* ThreadManagement.ThreadManagementService;
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      PullRequestWatchService.PullRequestWatchService,
      PullRequestWatchService.PullRequestWatchService.of({
        setWatching: () => Effect.die("unused"),
      }),
    ),
    Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        ...realProjects,
        getShell: () => Effect.succeedSome(project),
        listShells: () => Effect.succeed([project]),
      }),
    ),
    Layer.succeed(
      PullRequestReviewGuideService.PullRequestReviewGuideService,
      PullRequestReviewGuideService.PullRequestReviewGuideService.of({
        get: () => Effect.die("unused"),
        generate: () => Effect.die("unused"),
      }),
    ),
    Layer.succeed(
      Orchestrator.OrchestratorV2,
      Orchestrator.OrchestratorV2.of({
        ...realOrchestrator,
        getThreadShell: (id) =>
          Effect.succeed(id === thread.id ? v2PullRequestThread(thread) : null),
      }),
    ),
    pullRequestServiceTestLayer({
      addressedProject: () => Effect.succeed(project),
      ...pullRequests,
    }),
    gitManagerTestLayer({
      pullRequestRead: ({ reference }) =>
        Effect.gen(function* () {
          const read = yield* (
            pullRequests.detail?.({ ...reference, allowStale: false }) ??
            Effect.die("pullRequests.detail is not mocked")
          );
          const activity = yield* (
            pullRequests.activity?.(reference, "conversation") ??
            Effect.die("pullRequests.activity is not mocked")
          );
          return { detail: read, activity, diff: Option.none() };
        }),
    }),
    Layer.succeed(
      WorkspaceFolders.WorkspaceFolders,
      WorkspaceFolders.WorkspaceFolders.of({
        forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
        submodules: () => Effect.succeed([]),
        list: () => Effect.die("unused"),
        scan: () => Effect.die("unused"),
      }),
    ),
    NodeServices.layer,
    ServerSettings.layerTest({}),
    Layer.succeed(
      ThreadManagement.ThreadManagementService,
      ThreadManagement.ThreadManagementService.of({
        ...realThreads,
        getThreadShell: (id) =>
          Effect.succeed(
            id === thread.id
              ? {
                  ...v2PullRequestThread(thread),
                  activeRunId: RunId.make("run:pr-test"),
                  status: "running",
                }
              : McpToolAccessTestkit.liveThreadShell(id),
          ),
      }),
    ),
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  return <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(layerDependencies),
    );
});

/** The host's reactions, keyed by subject ("" is the PR itself), as the viewer sees them. */
const reactionStore = () => {
  const mine = new Map<string, Set<PullRequestReactionContent>>();
  const read = (subject: string): ReadonlyArray<PullRequestReaction> =>
    [...(mine.get(subject) ?? [])].map((content) => ({
      content,
      count: 1,
      actors: [],
      viewerHasReacted: true,
    }));
  const set = (subject: string, content: PullRequestReactionContent, reacted: boolean) => {
    const contents = mine.get(subject) ?? new Set();
    if (reacted) contents.add(content);
    else contents.delete(content);
    mine.set(subject, contents);
  };
  return { read, set };
};

it.layer(layerBaseSupport)("fwai PR tool actions", (it) => {
  describe("pull_request_review viewed files", () => {
    it.effect("marks files viewed on the host, reads them back, and unmarks them", () =>
      Effect.gen(function* () {
        const viewed = new Map<string, PullRequestFileViewed["state"]>();
        const call = yield* makeHarness({
          setFilesViewed: (input) =>
            Effect.sync(() => {
              expect(input).toMatchObject({ projectId: PROJECT_ID, number: 42 });
              for (const file of input.files) {
                if (file.viewed) viewed.set(file.path, "viewed");
                else viewed.delete(file.path);
              }
            }),
          filesViewed: () =>
            Effect.sync(() => ({
              files: [...viewed].map(([path, state]) => ({ path, state })),
              truncated: false,
            })),
        });

        const marked = yield* call("pull_request_review", {
          viewedFiles: { "src/a.ts": true, "src/b.ts": true },
        });
        expect(marked).toMatchObject({
          number: 42,
          viewedFiles: {
            files: [
              { path: "src/a.ts", state: "viewed" },
              { path: "src/b.ts", state: "viewed" },
            ],
            truncated: false,
          },
        });

        const unmarked = yield* call("pull_request_review", { viewedFiles: { "src/a.ts": false } });
        expect(unmarked.viewedFiles?.files).toEqual([{ path: "src/b.ts", state: "viewed" }]);

        const read = yield* call("pull_request_review", {});
        expect(read.viewedFiles?.files).toEqual([{ path: "src/b.ts", state: "viewed" }]);

        const refused = yield* call("pull_request_review", {
          verdict: "comment",
          viewedFiles: { "src/b.ts": false },
        }).pipe(Effect.flip);
        expect(refused._tag).toBe("PullRequestNothingToDoError");
        expect([...viewed.keys()]).toEqual(["src/b.ts"]);
      }),
    );

    it.effect("refuses a review body, comments or expectedHeadSha without a verdict", () =>
      Effect.gen(function* () {
        const call = yield* makeHarness({
          setFilesViewed: () => Effect.die("nothing may be marked"),
          filesViewed: () => Effect.die("a review without verdict must not read as success"),
          submitReview: () => Effect.die("nothing may be submitted"),
        });
        for (const params of [
          { body: "Found 2 bugs" },
          { comments: [{ path: "src/a.ts", line: 3, body: "Off by one" }] },
          { expectedHeadSha: "abc123", viewedFiles: { "src/a.ts": true } },
        ]) {
          const refused = yield* call("pull_request_review", params).pipe(Effect.flip);
          expect(refused._tag).toBe("PullRequestNothingToDoError");
          expect(refused.message).toContain("Pass verdict to submit the review.");
        }
      }),
    );

    it.effect("refuses an empty or overlong viewedFiles path instead of dropping it", () =>
      Effect.gen(function* () {
        const decode = Schema.decodeUnknownExit(Schema.Struct(FwaiPullRequestReviewFields));
        const long = "a".repeat(4097);
        expect(Exit.isFailure(decode({ viewedFiles: { "": true } }))).toBe(true);
        expect(Exit.isFailure(decode({ viewedFiles: { "src/a.ts": true, [long]: true } }))).toBe(
          true,
        );
        expect(decode({ viewedFiles: { ["a".repeat(4096)]: false } })).toStrictEqual(
          Exit.succeed({ viewedFiles: { ["a".repeat(4096)]: false } }),
        );

        const call = yield* makeHarness({
          setFilesViewed: () => Effect.die("a bad path must not be stored"),
        });
        const exit = yield* call("pull_request_review", {
          viewedFiles: { "": true, "src/a.ts": true },
        }).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
      }),
    );
  });

  describe("pull_request_respond comment edits and reactions", () => {
    it.effect(
      "rewrites a comment, and adds then removes reactions that pull_request_read shows",
      () =>
        Effect.gen(function* () {
          const bodies = new Map([
            ["IC_1", "Frist"],
            ["PRRC_1", "Nit: rename"],
          ]);
          const edits: Array<string> = [];
          const reactions = reactionStore();
          const activity = (): PullRequestActivity => ({
            comments: [
              {
                id: "IC_1",
                kind: "issue-comment",
                author: null,
                body: bodies.get("IC_1")!,
                createdAt: "2026-08-02T00:00:00.000Z",
                url: null,
                path: null,
                reviewState: null,
                reactions: reactions.read("IC_1"),
              },
            ],
            commentCount: 1,
            commentsTruncated: false,
            reviewThreads: [
              {
                id: "thread-1",
                path: "a.ts",
                line: 1,
                side: "right",
                isResolved: false,
                isOutdated: false,
                comments: [
                  {
                    id: "PRRC_1",
                    author: null,
                    body: bodies.get("PRRC_1")!,
                    createdAt: "2026-08-02T00:00:00.000Z",
                    url: null,
                    reactions: reactions.read("PRRC_1"),
                  },
                ],
              },
            ],
            commits: [],
            reactions: reactions.read(""),
          });
          const call = yield* makeHarness({
            detail: () => Effect.succeed(detail(false)),
            activity: () => Effect.sync(activity),
            updateComment: (input) =>
              Effect.sync(() => {
                edits.push(`${input.kind} ${input.commentId}`);
                bodies.set(input.commentId, input.body);
              }),
            setReaction: (input) =>
              Effect.sync(() => reactions.set(input.subjectId ?? "", input.content, input.reacted)),
            comment: () => Effect.die("an edit must not post a comment"),
            replyToThread: () => Effect.die("an edit must not post a reply"),
          });

          const edited = yield* call("pull_request_respond", {
            editCommentId: "IC_1",
            body: "First",
          });
          expect(edited).toMatchObject({ replied: false, edited: true });
          const editedInThread = yield* call("pull_request_respond", {
            reviewThreadId: "thread-1",
            editCommentId: "PRRC_1",
            body: "Nit: rename it",
            reaction: { content: "rocket", commentId: "PRRC_1" },
          });
          expect(editedInThread).toMatchObject({ edited: true, reaction: "added" });
          expect(edits).toEqual(["issue-comment IC_1", "review-comment PRRC_1"]);

          const reacted = yield* call("pull_request_respond", {
            reaction: { content: "thumbs-up" },
          });
          expect(reacted).toMatchObject({ replied: false, reaction: "added" });
          const read = yield* call("pull_request_read", { include: ["comments", "threads"] });
          expect(read.reactions).toEqual([{ content: "thumbs-up", count: 1, mine: true }]);
          expect(read.conversation?.comments?.[0]).toMatchObject({ id: "IC_1", body: "First" });
          expect(read.conversation?.reviewThreads?.[0]?.comments[0]).toEqual({
            id: "PRRC_1",
            author: null,
            body: "Nit: rename it",
            createdAt: "2026-08-02T00:00:00.000Z",
            reactions: [{ content: "rocket", count: 1, mine: true }],
          });

          const removed = yield* call("pull_request_respond", {
            reaction: { content: "thumbs-up", remove: true },
          });
          expect(removed).toMatchObject({ reaction: "removed" });
          yield* call("pull_request_respond", {
            reaction: { content: "rocket", commentId: "PRRC_1", remove: true },
          });
          const after = yield* call("pull_request_read", { include: ["threads"] });
          expect(after).not.toHaveProperty("reactions");
          expect(after.conversation?.reviewThreads?.[0]?.comments[0]).not.toHaveProperty(
            "reactions",
          );

          const missingBody = yield* call("pull_request_respond", { editCommentId: "IC_1" }).pipe(
            Effect.flip,
          );
          expect(missingBody._tag).toBe("PullRequestNothingToDoError");

          const missingId = yield* call("pull_request_respond", {
            editCommentKind: "issue-comment",
            body: "First",
          }).pipe(Effect.flip);
          expect(missingId._tag).toBe("PullRequestNothingToDoError");
          expect(missingId.message).toBe("editCommentKind needs editCommentId.");
        }),
    );
  });

  describe("pull_request_update actions", () => {
    it.effect(
      "runs each action after the PR's own edits, passing updateMethod to update-branch",
      () =>
        Effect.gen(function* () {
          const actions: Array<string> = [];
          const call = yield* makeHarness({
            runAction: (input) =>
              Effect.sync(() => {
                actions.push(
                  input.updateMethod === undefined
                    ? input.action
                    : `${input.action}:${input.updateMethod}`,
                );
                return undefined;
              }),
          });
          yield* call("pull_request_update", { state: "closed", action: "delete-branch" });
          yield* call("pull_request_update", { action: "update-branch", updateMethod: "rebase" });
          yield* call("pull_request_update", { action: "update-branch" });
          yield* call("pull_request_update", { action: "revert", updateMethod: "rebase" });
          yield* call("pull_request_update", { action: "approve-workflows" });
          expect(actions).toEqual([
            "close",
            "delete-branch",
            "update-branch:rebase",
            "update-branch",
            "revert",
            "approve-workflows",
          ]);
        }),
    );

    it.effect("turns auto-merge off after pull_request_merge turned it on", () =>
      Effect.gen(function* () {
        let autoMerge = false;
        const actions: Array<PullRequestAction> = [];
        const call = yield* makeHarness({
          detail: () => Effect.sync(() => detail(autoMerge)),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
          summary: (ref) =>
            Effect.succeed({
              provider: SourceControlProviderKind.make("github"),
              projectId: ref.projectId,
              repository: ref.repository,
              number: ref.number,
              title: "Add tools",
              url: "https://github.com/t3tools/t3code/pull/42",
              headBranch: GitRefName.make("tools"),
              baseBranch: GitRefName.make("main"),
              updatedAt: "2026-08-02T00:00:00.000Z",
              state: "open",
            }),
          runAction: (input) =>
            Effect.sync(() => {
              actions.push(input.action);
              if (input.action === "enable-auto-merge") autoMerge = true;
              if (input.action === "disable-auto-merge") autoMerge = false;
              return undefined;
            }),
        });
        yield* call("pull_request_merge", { expectedHeadSha: "abc123", auto: true });
        expect((yield* call("pull_request_read", {})).autoMergeEnabled).toBe(true);
        yield* call("pull_request_update", { action: "disable-auto-merge" });
        expect((yield* call("pull_request_read", {})).autoMergeEnabled).toBe(false);
        expect(actions).toEqual(["enable-auto-merge", "disable-auto-merge"]);
      }),
    );
  });
});
