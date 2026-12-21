import {
  EnvironmentId,
  EventId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type IssueCapabilities,
  type IssueReaction,
  type IssueReactionContent,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { McpServer, Toolkit, type Tool } from "effect/ai";

import * as FwaiMcpToolList from "../../../testkit/fwai/FwaiMcpToolList.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as IssueService from "../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../issue/IssueTrackerRegistry.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadIssueService from "../../orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../McpToolAccess.testkit.ts";
import * as IssuesHandlers from "../toolkits/issues/handlers.ts";
import { IssuesToolkit } from "../toolkits/issues/tools.ts";
import * as IssueUpdate from "./issueUpdate.ts";

const Tools = Toolkit.merge(IssuesToolkit, IssueUpdate.IssueUpdateToolkit);

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_ID = RunId.make("run-1");
const LINEAR = IssueTrackerKind.make("linear");
const URL = "https://linear.app/acme/issue/ENG-7/seven";

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const capabilities: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: true,
};

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: ENVIRONMENT_ID,
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["issues"]),
  issuedAt: 1,
};

/** One Linear issue held in memory: what the tracker writes is what the next read returns. */
const makeLinear = () => {
  const issue = {
    title: "Seven",
    body: "Repro steps",
    state: "Todo",
    labels: [] as ReadonlyArray<string>,
    assignees: [] as ReadonlyArray<string>,
    comments: [] as Array<{ id: string; body: string }>,
  };
  const reactions = new Map<string, Set<IssueReactionContent>>();
  const failures = { reaction: false };
  const reactionsOf = (subject: string): ReadonlyArray<IssueReaction> =>
    [...(reactions.get(subject) ?? [])].map((content) => ({
      content,
      count: 1,
      actors: [],
      viewerHasReacted: true,
    }));
  const tracker: StandaloneIssueTrackerApi = {
    kind: LINEAR,
    capabilities,
    standalone: {
      tracker: LINEAR,
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
    },
    parseIssueUrl: (link) =>
      link.href === URL
        ? { host: "linear.app", workspace: "acme", scope: "ENG", key: "ENG-7" }
        : null,
    probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
    getViewer: () => Effect.succeed("user"),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    getIssue: ({ key }) =>
      Effect.sync(() => ({
        key,
        displayKey: key,
        title: issue.title,
        url: URL,
        author: null,
        state: { category: issue.state === "Done" ? "closed" : "open", name: issue.state },
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-02T00:00:00.000Z",
        closedAt: null,
        assignees: issue.assignees.map((login) => ({ login, name: null, avatarUrl: null })),
        labels: issue.labels.map((name) => ({ name, color: null })),
        commentCount: issue.comments.length,
        capabilities,
        viewerPermissions: {
          setState: true,
          comment: true,
          edit: true,
          labels: true,
          assignees: true,
        },
        states: [
          { category: "open", name: "Todo" },
          { category: "closed", name: "Done" },
        ],
        viewer: "user",
        body: issue.body,
        reactions: reactionsOf(""),
        comments: issue.comments.map((comment) => ({
          id: comment.id,
          author: null,
          body: comment.body,
          createdAt: "2026-08-02T00:00:00.000Z",
          url: null,
          reactions: reactionsOf(comment.id),
        })),
        commentsCursor: null,
        events: [],
        linkedPullRequests: [],
      })),
    update: (input) =>
      Effect.sync(() => {
        if (input.title !== undefined) issue.title = input.title;
        if (input.body !== undefined) issue.body = input.body;
        if (input.labels !== undefined) issue.labels = input.labels;
        if (input.assignees !== undefined) issue.assignees = input.assignees;
      }),
    setState: (input) =>
      Effect.sync(() => {
        issue.state = input.state;
      }),
    comment: (input) =>
      Effect.sync(() => {
        issue.comments.push({ id: `comment-${issue.comments.length + 1}`, body: input.body });
      }),
    setReaction: (input) =>
      failures.reaction
        ? Effect.fail(
            new IssueTrackerError({
              tracker: LINEAR,
              operation: "setReaction",
              reason: "rate-limited",
              detail: "Linear allows 60 reactions a minute.",
              retryAt: 1_900_000_000_000,
            }),
          )
        : Effect.sync(() => {
            const subject = input.subjectId ?? "";
            const contents = reactions.get(subject) ?? new Set();
            if (input.reacted) contents.add(input.content);
            else contents.delete(input.content);
            reactions.set(subject, contents);
          }),
  };
  return { issue, tracker, failures };
};

const makeHarness = Effect.fn("makeFwaiIssuesHarness")(function* (
  tracker: StandaloneIssueTrackerApi,
) {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-fwai-issues-",
    name: "mcp-fwai-issues",
    environmentDescriptor: {
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:fwai-issues"),
        aggregateKind: "project",
        aggregateId: PROJECT_ID,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: PROJECT_ID,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        },
      });
      const shell = { ...liveThreadShell(THREAD_ID), projectId: PROJECT_ID };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("seed:thread:fwai-issues"),
          type: "thread.created",
          threadId: THREAD_ID,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(shell).thread,
        },
        {
          id: EventId.make("seed:run:fwai-issues"),
          type: "run.created",
          threadId: THREAD_ID,
          runId: RUN_ID,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: RUN_ID,
            threadId: THREAD_ID,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:fwai-issues:1"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: DateTime.makeUnsafe(0),
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ];
      yield* (yield* EventSink.EventSinkV2).write({ events });
      yield* (yield* IssueTrackerBindings.IssueTrackerBindingsRepository).set({
        projectId: PROJECT_ID,
        binding: { tracker: LINEAR, scope: "ENG" },
        updatedAt: project.updatedAt,
      });
    }),
  );
  const layerSupport = layerSeed.pipe(
    Layer.provideMerge(IssueTrackerBindings.layer.pipe(Layer.provideMerge(layerBase))),
  );
  const layerProjects = Layer.merge(
    layerSupport,
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          getShell: (id) =>
            Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
          listShells: () => Effect.succeed([project]),
        }),
      ),
    ).pipe(Layer.provide(layerSupport)),
  );
  const layerIssueService = IssueService.layer.pipe(
    Layer.provide(
      Layer.succeed(
        IssueTrackerRegistry.IssueTrackerRegistry,
        IssueTrackerRegistry.fromTrackers([tracker]),
      ),
    ),
    Layer.provideMerge(layerProjects),
  );
  const built = yield* Layer.build(
    Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer),
      McpToolAccess.HandlersLayer.layer(IssueUpdate.layer),
    ).pipe(
      Layer.provideMerge(ThreadIssueService.layer.pipe(Layer.provideMerge(layerIssueService))),
    ),
  );
  const toolkit = yield* Tools.pipe(Effect.provideContext(built));
  return <Name extends keyof typeof Tools.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => chunk.at(-1)!.result as Tool.Success<(typeof Tools.tools)[Name]>),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideContext(built),
    );
});

describe("fwai issue tool actions", () => {
  it("fwai_issue_update reaches agents as fwai_code_issue_update", () => {
    expect(Object.keys(IssueUpdate.IssueUpdateToolkit.tools)).toEqual(["fwai_issue_update"]);
    expect(agentMcpToolName(IssueUpdate.FWAI_ISSUE_UPDATE_TOOL)).toBe("fwai_code_issue_update");
  });

  it.effect("the MCP server offers fwai_issue_update as fwai_code_issue_update", () =>
    Effect.gen(function* () {
      const names = (yield* McpServer.McpServer).tools.map(({ tool }) => tool.name);
      expect(names).toContain("fwai_code_issue_update");
      expect(names).not.toContain("fwai_issue_update");
      expect(names).toContain("set_issue_state");
    }).pipe(Effect.provide(FwaiMcpToolList.layerRegisteredTools)),
  );

  it.effect("fwai_issue_update edits fields and leaves the state alone, as read_issue shows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const linear = makeLinear();
        const call = yield* makeHarness(linear.tracker);

        expect(
          yield* call("fwai_issue_update", {
            url: URL,
            title: "Seven, renamed",
            labels: ["bug", "ui"],
            assignees: ["ada"],
          }),
        ).toMatchObject({ key: "ENG-7", url: URL });
        expect(yield* call("read_issue", { url: URL })).toMatchObject({
          title: "Seven, renamed",
          body: "Repro steps",
          labels: ["bug", "ui"],
          assignees: ["ada"],
          state: { name: "Todo" },
        });

        yield* call("fwai_issue_update", {
          key: "ENG-7",
          body: "Fixed in ENG-8.",
          labels: ["bug"],
          assignees: [],
        });
        expect(yield* call("read_issue", { url: URL })).toMatchObject({
          title: "Seven, renamed",
          body: "Fixed in ENG-8.",
          labels: ["bug"],
          assignees: [],
          state: { name: "Todo" },
        });

        const nothing = yield* call("fwai_issue_update", { url: URL }).pipe(Effect.flip);
        expect(nothing).toMatchObject({ _tag: "IssueOperationError" });
        expect(nothing.message).toContain("Pass title, body, labels or assignees.");
        const nowhere = yield* call("fwai_issue_update", { title: "x" }).pipe(Effect.flip);
        expect(nowhere).toMatchObject({ _tag: "IssueTargetIncompleteError" });
      }),
    ),
  );

  it.effect("set_issue_state still only moves the state", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const linear = makeLinear();
        const call = yield* makeHarness(linear.tracker);
        yield* call("set_issue_state", { url: URL, state: "Done" });
        expect(yield* call("read_issue", { url: URL })).toMatchObject({
          title: "Seven",
          state: { name: "Done" },
        });
      }),
    ),
  );

  it.effect("a reaction failing after the comment posted keeps the tracker's reason", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const linear = makeLinear();
        const call = yield* makeHarness(linear.tracker);
        linear.failures.reaction = true;

        const failed = yield* call("comment_on_issue", {
          url: URL,
          body: "Looking into it.",
          reaction: { content: "eyes" },
        }).pipe(Effect.flip);
        expect(failed).toMatchObject({
          _tag: "IssueOperationError",
          operation: "react",
          reason: "rate-limited",
          retryAt: 1_900_000_000_000,
          detail:
            "The comment was posted, but this failed: Linear allows 60 reactions a minute. Retry with only reaction.",
        });
        expect(failed.message.match(/Issue operation/g)).toHaveLength(1);
        expect(failed).toHaveProperty("cause._tag", "IssueOperationError");
        expect(linear.issue.comments).toHaveLength(1);
      }),
    ),
  );

  it.effect("comment_on_issue adds and removes reactions on the issue and its comments", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const linear = makeLinear();
        const call = yield* makeHarness(linear.tracker);

        yield* call("comment_on_issue", { url: URL, reaction: { content: "heart" } });
        yield* call("comment_on_issue", {
          url: URL,
          body: "Looking into it.",
          reaction: { content: "eyes" },
        });
        yield* call("comment_on_issue", {
          url: URL,
          reaction: { content: "rocket", commentId: "comment-1" },
        });
        const read = yield* call("read_issue", { url: URL });
        expect(read.reactions).toEqual([
          { content: "heart", count: 1, mine: true },
          { content: "eyes", count: 1, mine: true },
        ]);
        expect(read.comments).toEqual([
          {
            id: "comment-1",
            author: null,
            body: "Looking into it.",
            createdAt: "2026-08-02T00:00:00.000Z",
            reactions: [{ content: "rocket", count: 1, mine: true }],
          },
        ]);

        yield* call("comment_on_issue", { url: URL, reaction: { content: "heart", remove: true } });
        yield* call("comment_on_issue", { url: URL, reaction: { content: "eyes", remove: true } });
        yield* call("comment_on_issue", {
          url: URL,
          reaction: { content: "rocket", commentId: "comment-1", remove: true },
        });
        const after = yield* call("read_issue", { url: URL });
        expect(after).not.toHaveProperty("reactions");
        expect(after.comments[0]).not.toHaveProperty("reactions");
        expect(linear.issue.comments).toHaveLength(1);

        const nothing = yield* call("comment_on_issue", { url: URL }).pipe(Effect.flip);
        expect(nothing.message).toContain("Pass body, reaction, or both.");
      }),
    ),
  );
});
