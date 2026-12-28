// oxlint-disable effecttsgo/node-builtin-import -- builds real repositories and session files on disk, synchronously, before the layers that read them
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, expect, it } from "@effect/vitest";
import {
  type ChangeRequest,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  type SourceControlCloneRepositoryInput,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import { fakeSourceControlProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as PersonalAgentService from "../../../personalAgent/PersonalAgentService.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { pullRequestServiceTestLayer } from "../../../../testkit/PullRequestFixtures.ts";
import * as GitManager from "../../../git/GitManager.ts";
import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "../../toolkits/project/handlers.ts";
import { ProjectToolkit } from "../../toolkits/project/tools.ts";

// The actions fwai adds to upstream's project tools, through upstream's handlers and the real
// services: a launch on a pull request, checked out by the real GitManager in a real repository,
// and status, cancel and retry of a background clone. Only the forge and the clone's network are
// kept in memory.

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

/** A project checkout whose origin publishes pull request 42's head as `refs/pull/42/head`. */
const scratch = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-pr-")));
afterAll(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));
const workspaceRoot = NodePath.join(scratch, "app");
const origin = NodePath.join(scratch, "origin.git");
git(scratch, ["init", "--bare", "-b", "main", origin]);
git(scratch, ["init", "-b", "main", workspaceRoot]);
NodeFS.writeFileSync(NodePath.join(workspaceRoot, "README.md"), "app\n");
git(workspaceRoot, ["add", "README.md"]);
git(workspaceRoot, ["commit", "-m", "init"]);
git(workspaceRoot, ["remote", "add", "origin", origin]);
git(workspaceRoot, ["push", "-u", "origin", "main"]);
git(workspaceRoot, ["checkout", "-b", "feature/login"]);
NodeFS.writeFileSync(NodePath.join(workspaceRoot, "login.ts"), "export {};\n");
git(workspaceRoot, ["add", "login.ts"]);
git(workspaceRoot, ["commit", "-m", "login"]);
const headSha = git(workspaceRoot, ["rev-parse", "HEAD"]);
git(workspaceRoot, ["push", "origin", "feature/login", "HEAD:refs/pull/42/head"]);
git(workspaceRoot, ["checkout", "main"]);
git(workspaceRoot, ["branch", "-D", "feature/login"]);

/** The worktree that has `branch` checked out. */
const worktreeOf = (branch: string) => {
  const entry = git(workspaceRoot, ["worktree", "list", "--porcelain"])
    .split("\n\n")
    .find((block) => block.includes(`branch refs/heads/${branch}`));
  return entry!.split("\n")[0]!.slice("worktree ".length);
};

const projectId = ProjectId.make("project:app");
const modelSelection = { instanceId: "codex", model: "gpt-5" };

const world = {
  launched: [] as Array<ThreadLaunch.ThreadLaunchInput>,
  cloned: [] as Array<SourceControlCloneRepositoryInput>,
  /** Every time anything asked to run the project's setup script. */
  setupRuns: [] as Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>,
  /** Threads `assertCheckoutIdle` finds at work in the project checkout. */
  busy: [] as Array<{ readonly id: ThreadId; readonly title: string }>,
};

const base = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "fwai-project-actions",
  prefix: "fwai-project-actions-",
});

const seeded = Layer.effectDiscard(
  ProjectStore.ProjectStoreV2.use((projects) =>
    projects.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:app"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-01-01T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "app",
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    }),
  ),
).pipe(Layer.provideMerge(base));

/** The forge: pull request 42 of acme/app; `gh pr checkout` is a fetch of its head ref. */
const github = SourceControlProviderKind.make("github");
const forge = fakeSourceControlProvider("github", {
  getChangeRequest: () =>
    Effect.succeed({
      provider: github,
      number: 42,
      title: "Login",
      url: "https://github.com/acme/app/pull/42",
      baseRefName: "main",
      headRefName: "feature/login",
      headSha,
      state: "open",
      updatedAt: Option.none(),
    } satisfies ChangeRequest),
  checkoutChangeRequest: (input) =>
    Effect.sync(() => {
      git(input.cwd, ["fetch", "origin", "refs/pull/42/head:feature/login"]);
      git(input.cwd, ["checkout", "feature/login"]);
    }),
});
const forges = Layer.succeed(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.SourceControlProviderRegistry.of({
    resolveLink: () => Effect.undefined,
    get: () => Effect.succeed(forge),
    resolveHandle: () => Effect.succeed({ provider: forge, context: null }),
    resolve: () => Effect.succeed(forge),
    discover: Effect.succeed([]),
  }),
);

/** The real runner, watched: whoever asks to run the setup script is recorded. */
const setupScripts = Layer.effect(
  ProjectSetupScriptRunner.ProjectSetupScriptRunner,
  Effect.map(ProjectSetupScriptRunner.ProjectSetupScriptRunner, (real) =>
    ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
      runForThread: (input) =>
        Effect.sync(() => world.setupRuns.push(input)).pipe(
          Effect.andThen(real.runForThread(input)),
        ),
    }),
  ),
).pipe(Layer.provide(seeded));

/** Upstream's pull request checkout: the real workflow over the real GitManager. */
const gitWorkflow = GitWorkflowService.layer.pipe(
  Layer.provide(GitManager.layer),
  Layer.provide(Layer.mergeAll(forges, setupScripts, pullRequestServiceTestLayer())),
  Layer.provide(seeded),
);

/** Git and the forge: clones happen in memory. */
const repositories = Layer.effect(
  SourceControlRepositoryService.SourceControlRepositoryService,
  Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
    SourceControlRepositoryService.SourceControlRepositoryService.of({
      ...real,
      prepareClone: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: "https://github.com/acme/app.git",
          cloneUrl: "https://github.com/acme/app.git",
          repository: null,
        }),
      // An agent's clone finishes; a background clone runs until it is cancelled.
      cloneRepository: (input, options) =>
        options?.timeoutMs === null
          ? Effect.sync(() => {
              world.cloned.push(input);
              return {
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/acme/app.git",
                repository: null,
              };
            })
          : Effect.never,
      discardClone: () => Effect.void,
    }),
  ),
).pipe(Layer.provide(base));

const overrides = Layer.mergeAll(
  repositories,
  // Fresh: the support graph's tracker, memoized by reference, clones through the real service.
  Layer.fresh(ProjectCloneTracker.layer).pipe(Layer.provide(repositories)),
  gitWorkflow,
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (id) =>
          id === WINDOW ? Effect.succeed(windowShell) : real.getThreadShell(id),
        getThreadRecords: (id, ...rest) =>
          id === WINDOW
            ? Effect.succeed({ thread: windowShell, messages: [windowMessage] } as never)
            : real.getThreadRecords(id, ...rest),
        getShellSnapshot: (input) =>
          real.getShellSnapshot(input).pipe(
            Effect.map((snapshot) => ({
              ...snapshot,
              threads: [
                ...snapshot.threads,
                ...world.busy.map((thread) => ({
                  ...liveThreadShell(thread.id),
                  title: thread.title,
                  projectId,
                  activityRunStatus: "running" as const,
                })),
              ],
            })),
          ),
      }),
    ),
  ),
  // The launch itself, whose setup step runs the script only for a caller in Full access, is
  // ThreadLaunchService's; here it records what it was asked to bind.
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (launch) => {
          world.launched.push(launch);
          return Effect.succeed({
            threadId: launch.threadId!,
            projection: idleThreadProjection({
              ...liveThreadShell(launch.threadId!),
              projectId,
              title: launch.title,
              runtimeMode: launch.runtimeMode,
            }),
            resumed: false,
          });
        },
      }),
    ),
  ),
).pipe(Layer.provide(seeded));

const layer = Layer.mergeAll(
  seeded,
  overrides,
  ProviderRegistryMock.layer([]),
  DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
);

/** The personal agent's window, in full access, answering a message of its user's. */
const WINDOW = ThreadId.make("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21");
const windowShell = { ...liveThreadShell(WINDOW), projectId, runtimeMode: "full-access" as const };
const windowMessage = {
  id: "message:user",
  createdBy: "user",
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
};

/** An MCP client paired at `access`; one below Full access launches in approval-required. */
const client = (access: "approval-required" | "full-access") =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment:actions"),
    requestNamespace: "client:actions",
    thread: undefined,
    client: { sessionId: "session-actions", label: "fwai CLI", access },
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 0,
  });

const call = (
  name: "t3_thread_launch" | "t3_project_clone",
  input: Record<string, unknown>,
  access: "approval-required" | "full-access" = "full-access",
) =>
  Effect.gen(function* () {
    const toolkit = yield* ProjectToolkit;
    return yield* toolkit.handle(name, input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result as Record<string, unknown> | undefined),
    );
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(client(access)),
      ),
    ),
  );

it.layer(layer)("project tool actions", (it) => {
  it.effect(
    "a thread the agent's window opens runs in Auto, unless its user wants another mode",
    () =>
      Effect.gen(function* () {
        const granted: Array<string> = [];
        const launch = Effect.fnUntraced(
          function* (input: Record<string, unknown>) {
            world.launched.length = 0;
            const toolkit = yield* ProjectToolkit;
            yield* toolkit
              .handle("t3_thread_launch", {
                projectId,
                title: "Docs",
                modelSelection,
                ...input,
              } as never)
              .pipe(Stream.unwrap, Stream.runDrain, Effect.ignore);
            return world.launched[0]?.runtimeMode;
          },
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(McpInvocationContext.McpInvocationContext, {
                    environmentId: EnvironmentId.make("environment:actions"),
                    requestNamespace: "window:actions",
                    thread: {
                      threadId: WINDOW,
                      providerSessionId: "session",
                      providerInstanceId: ProviderInstanceId.make(modelSelection.instanceId),
                    },
                    client: undefined,
                    capabilities: new Set(["orchestration" as const]),
                    issuedAt: 0,
                    fwaiRun: { runId: "run:user" },
                  }),
                  Layer.succeed(PersonalAgentService.PersonalAgentService, {
                    currentWindow: Effect.succeed(WINDOW),
                    openedThread: () => Effect.undefined,
                    recordOpenedThread: () => Effect.void,
                    setTaskGrant: (_id: string, mode: string) =>
                      Effect.sync(() => void granted.push(mode)),
                  } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
                ),
              ),
            ),
          ),
        );
        expect(yield* launch({})).toBe("auto");
        expect(yield* launch({ runtimeMode: "full-access" })).toBe("full-access");
        // Nothing starts with a permission that means nothing there.
        expect(yield* launch({ approveForUser: true })).toBeUndefined();
        expect(granted).toEqual([]);
        const supervised = { runtimeMode: "approval-required", approveForUser: true };
        expect(yield* launch(supervised)).toBe("approval-required");
        expect(granted).toEqual(["approval-required"]);
      }),
  );

  it.effect("a launch on a pull request checks its head out in a worktree and runs no setup", () =>
    Effect.gen(function* () {
      world.launched.length = 0;
      world.setupRuns.length = 0;
      const result = yield* call(
        "t3_thread_launch",
        {
          projectId,
          title: "Review PR 42",
          modelSelection,
          workspaceStrategy: { type: "pull_request", reference: "42" },
        },
        "approval-required",
      );
      expect(result).toMatchObject({ projectId });
      const bound = world.launched[0]!.workspaceStrategy;
      expect(bound).toMatchObject({ type: "existing_worktree", branch: "feature/login" });
      const worktreePath = (bound as { readonly worktreePath: string }).worktreePath;
      expect(worktreePath).not.toBe(workspaceRoot);
      expect(git(worktreePath, ["rev-parse", "HEAD"])).toBe(headSha);
      expect(world.launched[0]!.runtimeMode).toBe("approval-required");
      // The checkout asks for no setup script; only the launch's own access-checked step may.
      expect(world.setupRuns).toEqual([]);
    }),
  );

  it.effect("a local launch checks out the pull request only while no thread works there", () =>
    Effect.gen(function* () {
      world.launched.length = 0;
      world.setupRuns.length = 0;
      // The worktree launch above holds the head branch; a local checkout needs it free.
      git(workspaceRoot, ["worktree", "remove", "--force", worktreeOf("feature/login")]);
      git(workspaceRoot, ["branch", "-D", "feature/login"]);
      const launch = {
        projectId,
        title: "Fix PR 42 in place",
        modelSelection,
        workspaceStrategy: { type: "pull_request", reference: "42", mode: "local" },
      };
      world.busy.push({ id: ThreadId.make("thread:busy"), title: "Busy thread" });
      expect(yield* call("t3_thread_launch", launch, "approval-required")).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("No thread was created."),
      });
      expect(git(workspaceRoot, ["branch", "--show-current"])).toBe("main");
      expect(world.launched).toEqual([]);

      world.busy.length = 0;
      yield* call("t3_thread_launch", launch, "approval-required");
      expect(git(workspaceRoot, ["branch", "--show-current"])).toBe("feature/login");
      expect(world.launched[0]!.workspaceStrategy).toEqual({
        type: "root",
        branch: "feature/login",
      });
      expect(world.setupRuns).toEqual([]);
    }),
  );

  it.effect("project_clone clones as before, and cancels and retries a background clone", () =>
    Effect.gen(function* () {
      world.cloned.length = 0;
      expect(
        yield* call("t3_project_clone", {
          repository: "acme/app",
          destinationPath: "/home/user/code/app",
        }),
      ).toMatchObject({ cwd: "/home/user/code/app" });
      expect(world.cloned).toEqual([
        { repository: "acme/app", destinationPath: "/home/user/code/app" },
      ]);
      expect(yield* call("t3_project_clone", { repository: "acme/app" })).toMatchObject({
        code: "invalid_request",
        message: "clone needs `destinationPath`.",
      });

      // A project added from a repository clones in the background, as the UI starts it.
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const cloning = ProjectId.make("project:cloning");
      yield* tracker.start(
        {
          projectId: cloning,
          title: "cloning",
          createdAt: "2026-12-20T00:00:00.000Z",
          repository: "acme/app",
          destinationPath: "/home/user/code/cloning",
        },
        { createProject: () => Effect.void, onCloned: () => Effect.void },
      );
      const phases = (input: Record<string, unknown>) =>
        call("t3_project_clone", { action: "status", ...input }).pipe(
          Effect.map((result) =>
            ((result?.clones ?? []) as ReadonlyArray<{ readonly phase: string }>).map(
              (clone) => clone.phase,
            ),
          ),
        );
      expect(yield* phases({})).toEqual(["running"]);
      expect(yield* call("t3_project_clone", { action: "cancel", projectId: cloning })).toEqual({
        applied: true,
      });
      expect(yield* phases({ projectId: cloning })).toEqual(["cancelled"]);
      expect(yield* call("t3_project_clone", { action: "retry", projectId: cloning })).toEqual({
        applied: true,
      });
      expect(yield* phases({ projectId: cloning })).toEqual(["running"]);
      // Nothing to retry while it runs, and the next cancel stops it again.
      expect(yield* call("t3_project_clone", { action: "retry", projectId: cloning })).toEqual({
        applied: false,
      });
      expect(yield* call("t3_project_clone", { action: "cancel", projectId: cloning })).toEqual({
        applied: true,
      });
      expect(yield* phases({ projectId: ProjectId.make("project:none") })).toEqual([]);
    }),
  );
});
