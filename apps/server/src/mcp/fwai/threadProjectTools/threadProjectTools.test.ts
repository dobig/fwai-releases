// oxlint-disable effecttsgo/node-builtin-import -- builds real repositories and session files on disk, synchronously, before the layers that read them
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import { fakeSourceControlProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { Tool, Toolkit } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderSessionRuntime from "../../../persistence/ProviderSessionRuntime.ts";
import * as AgentSessionImporter from "../../../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../../../project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../../../project/ThreadWorkspaceService.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as WorkflowRuntime from "../../../workflows/WorkflowRuntime.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import * as WorktreeHandlers from "../../toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "../../toolkits/worktree/tools.ts";
import * as AgentSessions from "./agentSessions.ts";
import * as LayoutCommandApprovals from "./layoutCommandApprovals.ts";
import * as Projects from "./projects.ts";
import * as WorkflowDefinitions from "./workflowDefinitions.ts";

// Each call goes through McpToolAccess and the handler into the service the UI's RPC uses: the
// real ones over an in-memory environment and real folders, session files and repositories. Only
// the forge is kept in memory; its new repository is a bare one on disk.

const environmentId = EnvironmentId.make("environment:tools");
const callerId = ThreadId.make("thread:caller");

type Access = "full-access" | "approval-required";

const clientScope = (access: Access) =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId,
    requestNamespace: `client:${access}`,
    thread: undefined,
    client: { sessionId: `session-${access}`, label: "fwai CLI", access },
    capabilities: new Set(["orchestration" as const, "worktree" as const]),
    issuedAt: 0,
  });

const threadScope = (threadId: ThreadId) =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId,
    requestNamespace: "provider-session",
    thread: {
      threadId,
      providerSessionId: "provider-session",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration" as const, "worktree" as const]),
    issuedAt: 0,
  });

/** A real folder tree the tests share: other CLIs' homes, workflow files, repositories. */
const fixtures = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-thread-project-tools-")),
);
afterAll(() => NodeFS.rmSync(fixtures, { recursive: true, force: true }));
const at = (...parts: ReadonlyArray<string>) => NodePath.join(fixtures, ...parts);
const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
const repository = (folder: string) => {
  NodeFS.mkdirSync(folder, { recursive: true });
  git(folder, "init", "-b", "main");
  NodeFS.writeFileSync(NodePath.join(folder, "README.md"), "x\n");
  git(folder, "add", "README.md");
  git(folder, "commit", "-m", "init");
  return folder;
};

const sessionsProjectRoot = at("sessions-app");
NodeFS.mkdirSync(sessionsProjectRoot, { recursive: true });
const rollout = at("codex", "sessions", "2026", "12", "20", "rollout-2026-12-20T10-00-00-s1.jsonl");
NodeFS.mkdirSync(NodePath.dirname(rollout), { recursive: true });
NodeFS.writeFileSync(
  rollout,
  [
    { type: "session_meta", payload: { id: "codex-session-1", cwd: sessionsProjectRoot } },
    { type: "event_msg", payload: { type: "user_message", message: "Fix the login form" } },
    { type: "event_msg", payload: { type: "agent_message", message: "Fixed it." } },
  ]
    .map((line) => JSON.stringify({ timestamp: "2026-12-20T10:00:00.000Z", ...line }))
    .join("\n"),
);
NodeFS.mkdirSync(at("claude"), { recursive: true });

const workflowsDirectory = at("workflows");
const workflowSource = (name: string) => `const { workflow } = T3;
workflow(${JSON.stringify(name)}, { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed("done"),
);
`;
NodeFS.mkdirSync(workflowsDirectory, { recursive: true });
NodeFS.writeFileSync(NodePath.join(workflowsDirectory, "review.ts"), workflowSource("review"));

/** A project folder that is not itself a repository but holds two. */
const shop = at("shop");
const api = repository(at("shop", "api"));
const web = repository(at("shop", "web"));

/** Where a published project's forge repository lives. */
const forgeRepository = at("forge", "acme-app.git");
NodeFS.mkdirSync(forgeRepository, { recursive: true });
git(forgeRepository, "init", "--bare", "-b", "main");

const base = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "fwai-thread-project-tools",
  prefix: "fwai-thread-project-tools-",
  settings: {
    providerInstances: {
      [ProviderInstanceId.make("codex")]: {
        driver: ProviderDriverKind.make("codex"),
        config: { homePath: at("codex") },
      },
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { homePath: at("claude") },
      },
      // Keeps the default Pi instance off the developer's real ~/.pi.
      [ProviderInstanceId.make("pi")]: {
        driver: ProviderDriverKind.make("pi"),
        enabled: true,
        environment: [
          { name: "PI_CODING_AGENT_DIR", value: at("pi"), sensitive: false },
          { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
        ],
        config: {},
      },
    },
  },
});

/** The forge: creating `acme/app` makes a bare repository on disk to push to. */
const forge = fakeSourceControlProvider("github", {
  createRepository: (input) =>
    Effect.succeed({
      nameWithOwner: input.repository,
      url: forgeRepository,
      sshUrl: forgeRepository,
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

/** Threads that are in a run, beside the calling thread. */
const running = new Set<ThreadId>();

/** Which checkouts had their repository identity read again, by the real resolver. */
const resolved: Array<string> = [];

const services = Layer.mergeAll(
  ThreadWorkspaceService.layer,
  // A calling thread is in a run, as a running agent's is.
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          threadId === callerId
            ? Effect.succeed(liveThreadShell(threadId))
            : real.getThreadShell(threadId).pipe(
                Effect.map((shell) =>
                  shell !== null && running.has(threadId)
                    ? {
                        ...shell,
                        activeRunId: RunId.make("run:task"),
                        status: "running" as const,
                      }
                    : shell,
                ),
              ),
      }),
    ),
  ),
  Layer.fresh(SourceControlRepositoryService.layer).pipe(Layer.provide(forges)),
  Layer.effect(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    Effect.map(RepositoryIdentityResolver.RepositoryIdentityResolver, (real) =>
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        ...real,
        resolve: (cwd, options) =>
          Effect.sync(() => resolved.push(cwd)).pipe(Effect.andThen(real.resolve(cwd, options))),
      }),
    ),
  ),
  // Other CLIs' sessions under the homes the settings name.
  AgentSessionImporter.layer.pipe(
    Layer.provideMerge(AgentSessionScanner.layer),
    Layer.provideMerge(ProviderSessionRuntime.layer),
  ),
  // The definition files; no workflow runs in these tests, so no engine starts.
  Layer.effectContext(
    WorkflowRuntime.make(
      Effect.succeed(() => Layer.succeed(Workflows.Workflows, Workflows.off)),
      workflowsDirectory,
      Effect.succeed(false),
    ),
  ),
  WorktreeMcpService.layer,
).pipe(Layer.provide(base));

const layer = Layer.mergeAll(
  base,
  services,
  LayoutCommandApprovals.layerStore.pipe(Layer.provide(base)),
);

/** The last result of one call through `handlers`, as `scope`. */
const callWith =
  <Tools extends Record<string, Tool.Any>, EX, RX>(
    toolkit: Toolkit.Toolkit<Tools>,
    handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
  ) =>
  (
    name: keyof Tools & string,
    input: Record<string, unknown>,
    scope: Layer.Layer<McpInvocationContext.McpInvocationContext> = clientScope("full-access"),
  ) =>
    Effect.gen(function* () {
      const built = yield* toolkit;
      return yield* built.handle(name, input as never).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result as Record<string, unknown> | undefined),
      );
    }).pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(handlers).pipe(Layer.provideMerge(scope))),
    );

const callProject = callWith(Projects.ProjectToolkit, Projects.layer);
const callSessions = callWith(AgentSessions.AgentSessionsToolkit, AgentSessions.layer);
const callDefinitions = callWith(
  WorkflowDefinitions.WorkflowDefinitionsToolkit,
  WorkflowDefinitions.layer,
);
const callWorktree = callWith(WorktreeToolkit, WorktreeHandlers.layer);

/** A project registered on a real folder, with `t3.json` when given. */
const projectOnDisk = (name: string, t3Json?: unknown) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: `fwai-${name}-` });
    if (t3Json !== undefined)
      yield* fileSystem.writeFileString(`${workspaceRoot}/t3.json`, JSON.stringify(t3Json));
    const projects = yield* ProjectService.ProjectService;
    return yield* projects.create({
      commandId: CommandId.make(`command:project:${name}`),
      projectId: ProjectId.make(`project:${name}`),
      title: name,
      workspaceRoot,
    });
  });

it("agents see each tool under a fwai_code_ name", () => {
  const names = [
    ...Object.keys(Projects.ProjectToolkit.tools),
    ...Object.keys(AgentSessions.AgentSessionsToolkit.tools),
    ...Object.keys(WorkflowDefinitions.WorkflowDefinitionsToolkit.tools),
  ].map(agentMcpToolName);
  expect(names).toEqual([
    "fwai_code_project_from_thread",
    "fwai_code_project_layout_commands",
    "fwai_code_project_publish",
    "fwai_code_agent_sessions",
    "fwai_code_workflow_definitions",
  ]);
});

it.layer(layer)("thread and project tools", (it) => {
  it.effect("project_from_thread makes a No project thread's folder a project", () =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const fileSystem = yield* FileSystem.FileSystem;
      const { projectId: scratchId } = yield* folders.ensureScratchProject.pipe(Effect.orDie);
      const scratchRoot = Option.getOrThrow(yield* folders.scratchRoot);
      const folder = `${scratchRoot}/notes`;
      yield* fileSystem.makeDirectory(folder, { recursive: true });
      const threadId = ThreadId.make("thread:notes");
      yield* threads.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:thread:notes"),
        threadId,
        projectId: scratchId,
        title: "Notes",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: folder,
      });

      // Below full access nothing moves.
      const refused = yield* callProject(
        "fwai_project_from_thread",
        { threadId },
        clientScope("approval-required"),
      );
      expect(refused).toMatchObject({ code: "capability_denied" });
      expect((yield* threads.getThreadShell(threadId))?.projectId).toBe(scratchId);

      const result = yield* callProject("fwai_project_from_thread", { threadId });
      const projectId = result?.projectId as ProjectId;
      expect(projectId).not.toBe(scratchId);
      expect((yield* threads.getThreadShell(threadId))?.projectId).toBe(projectId);
      const project = yield* ProjectService.ProjectService.use((projects) =>
        projects.getById(projectId),
      );
      expect(Option.getOrThrow(project).workspaceRoot).toBe(folder);
    }),
  );

  it.effect("project_layout_commands reads, approves and revokes the layout commands", () =>
    Effect.gen(function* () {
      const project = yield* projectOnDisk("layout", {
        worktreeLayout: { create: "./layout create", remove: "./layout remove" },
      });
      const read = () => callProject("fwai_project_layout_commands", { projectId: project.id });
      expect(yield* read()).toEqual({
        commands: [
          { kind: "create", command: "./layout create", approved: false },
          { kind: "remove", command: "./layout remove", approved: false },
        ],
      });
      // Text other than what the file holds now approves nothing.
      yield* callProject("fwai_project_layout_commands", {
        projectId: project.id,
        action: "approve",
        kind: "create",
        command: "./something else",
      });
      expect((yield* read())?.commands).toContainEqual({
        kind: "create",
        command: "./layout create",
        approved: false,
      });
      expect(
        yield* callProject("fwai_project_layout_commands", {
          projectId: project.id,
          action: "approve",
          kind: "create",
          command: "./layout create",
        }),
      ).toEqual({
        commands: [
          { kind: "create", command: "./layout create", approved: true },
          { kind: "remove", command: "./layout remove", approved: false },
        ],
      });
      expect(
        yield* callProject("fwai_project_layout_commands", {
          projectId: project.id,
          action: "revoke",
          kind: "create",
        }),
      ).toEqual({
        commands: [
          { kind: "create", command: "./layout create", approved: false },
          { kind: "remove", command: "./layout remove", approved: false },
        ],
      });
      const plain = yield* projectOnDisk("plain");
      expect(yield* callProject("fwai_project_layout_commands", { projectId: plain.id })).toEqual({
        commands: [],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("project_layout_commands approves only for a full-access caller", () =>
    Effect.gen(function* () {
      const project = yield* projectOnDisk("layout-refused", {
        worktreeLayout: { create: "./layout create" },
      });
      const refused = yield* callProject(
        "fwai_project_layout_commands",
        { projectId: project.id, action: "approve", kind: "create", command: "./layout create" },
        clientScope("approval-required"),
      );
      expect(refused).toMatchObject({ code: "capability_denied" });
      expect(yield* callProject("fwai_project_layout_commands", { projectId: project.id })).toEqual(
        { commands: [{ kind: "create", command: "./layout create", approved: false }] },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("project_publish publishes the project's folder and refreshes its identity", () =>
    Effect.gen(function* () {
      resolved.length = 0;
      const project = yield* projectOnDisk("publish");
      git(project.workspaceRoot, "init", "-b", "main");
      NodeFS.writeFileSync(NodePath.join(project.workspaceRoot, "app.ts"), "export {};\n");
      git(project.workspaceRoot, "add", "app.ts");
      git(project.workspaceRoot, "commit", "-m", "app");
      const result = yield* callProject("fwai_project_publish", {
        projectId: project.id,
        provider: "github",
        repository: "acme/app",
        visibility: "private",
      });
      expect(result).toMatchObject({ remoteName: "origin", branch: "main", status: "pushed" });
      expect(git(project.workspaceRoot, "remote", "get-url", "origin")).toBe(forgeRepository);
      expect(git(forgeRepository, "rev-parse", "main")).toBe(
        git(project.workspaceRoot, "rev-parse", "HEAD"),
      );
      expect(resolved).toContain(project.workspaceRoot);
      expect(
        yield* callProject("fwai_project_publish", {
          projectId: "project:missing",
          provider: "github",
          repository: "acme/x",
          visibility: "public",
        }),
      ).toMatchObject({ code: "invalid_request", message: "The project was not found." });
    }).pipe(Effect.scoped),
  );

  // On the real clock: the scanner bounds its file reads with timeouts.
  it.effect("agent_sessions scans other CLIs' sessions and imports a project's as threads", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        // Written just now, so it is among the recent sessions the import takes.
        const now = (yield* Clock.currentTimeMillis) / 1000;
        yield* FileSystem.FileSystem.use((fileSystem) => fileSystem.utimes(rollout, now, now));
        const candidate = () =>
          callSessions("fwai_agent_sessions", { action: "scan" }).pipe(
            Effect.map((result) =>
              (
                (result?.candidates ?? []) as ReadonlyArray<{
                  readonly path: string;
                  readonly projectId?: string;
                  readonly threadCount: number;
                  readonly alreadyImported: boolean;
                }>
              ).find((entry) => entry.path === sessionsProjectRoot),
            ),
          );
        // A folder no project has yet: nothing to import into.
        const found = yield* candidate();
        expect(found).toMatchObject({ threadCount: 1, alreadyImported: false });
        expect(found).not.toHaveProperty("projectId");

        const projects = yield* ProjectService.ProjectService;
        const project = yield* projects.create({
          commandId: CommandId.make("command:project:sessions"),
          projectId: ProjectId.make("project:sessions"),
          title: "sessions-app",
          workspaceRoot: sessionsProjectRoot,
        });
        expect(yield* candidate()).toMatchObject({ projectId: project.id, alreadyImported: true });
        expect(yield* callSessions("fwai_agent_sessions", { action: "import" })).toMatchObject({
          code: "invalid_request",
          message: "import needs `projectId`.",
        });
        const threads = yield* ThreadManagement.ThreadManagementService;
        const importedThreads = threads
          .getShellSnapshot({})
          .pipe(
            Effect.map((snapshot) =>
              snapshot.threads.filter((thread) => thread.projectId === project.id),
            ),
          );
        expect(
          yield* callSessions(
            "fwai_agent_sessions",
            { action: "import", projectId: project.id },
            clientScope("approval-required"),
          ),
        ).toMatchObject({ code: "capability_denied" });
        expect(yield* importedThreads).toEqual([]);

        expect(
          yield* callSessions("fwai_agent_sessions", { action: "import", projectId: project.id }),
        ).toMatchObject({ importedCount: 1 });
        // A session already imported is not imported twice.
        expect(
          yield* callSessions("fwai_agent_sessions", { action: "import", projectId: project.id }),
        ).toMatchObject({ importedCount: 0 });
        const imported = yield* importedThreads;
        expect(imported.map((thread) => thread.title)).toEqual(["Fix the login form"]);
      }),
    ),
  );

  it.effect("workflow_definitions reads, saves and deletes definition files", () =>
    Effect.gen(function* () {
      const call = (input: Record<string, unknown>, access: Access = "full-access") =>
        callDefinitions("fwai_workflow_definitions", input, clientScope(access));
      const onDisk = (name: string) => NodePath.join(workflowsDirectory, name);

      // Without a name only summaries come back; with one, its source too.
      expect(yield* call({ action: "read" })).toMatchObject({
        directory: workflowsDirectory,
        single: false,
        files: [{ name: "review.ts", workflows: ["review@1"], problems: [] }],
      });
      expect(
        (((yield* call({ action: "read" }))?.files ?? []) as ReadonlyArray<object>)[0],
      ).not.toHaveProperty("source");
      expect(yield* call({ action: "read", name: "review.ts" })).toMatchObject({
        files: [{ name: "review.ts", source: workflowSource("review") }],
      });

      expect(
        yield* call({ action: "save", name: "release.ts", source: workflowSource("release") }),
      ).toMatchObject({ changed: true, problems: [] });
      expect(NodeFS.readFileSync(onDisk("release.ts"), "utf8")).toBe(workflowSource("release"));
      // A file that does not load is not written, and says why.
      const broken = yield* call({ action: "save", name: "broken.ts", source: "workflow(\n];" });
      expect(broken).toMatchObject({ changed: false });
      expect(NodeFS.existsSync(onDisk("broken.ts"))).toBe(false);
      expect(yield* call({ action: "delete", name: "release.ts" })).toMatchObject({
        changed: true,
        problems: [],
      });
      expect(NodeFS.existsSync(onDisk("release.ts"))).toBe(false);

      // Code the server runs: only the broadest caller changes it.
      expect(
        yield* call(
          { action: "save", name: "x.ts", source: workflowSource("x") },
          "approval-required",
        ),
      ).toMatchObject({ code: "capability_denied" });
      expect(NodeFS.existsSync(onDisk("x.ts"))).toBe(false);
      expect(yield* call({ action: "read", name: "missing.ts" })).toMatchObject({
        code: "invalid_request",
      });
    }),
  );

  it.effect("worktree_status shows this thread's task folder and adds a repository to it", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const project = yield* projects.create({
        commandId: CommandId.make("command:project:shop"),
        projectId: ProjectId.make("project:shop"),
        title: "shop",
        workspaceRoot: shop,
      });
      const taskFolders = yield* TaskFolders.TaskFolders;
      const plan = yield* taskFolders.plan({
        projectId: project.id,
        repositories: [{ path: api }],
      });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "feature",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const threadId = ThreadId.make("thread:task");
      yield* ThreadManagement.ThreadManagementService.use((threads) =>
        threads.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:thread:task"),
          threadId,
          projectId: project.id,
          title: "Task",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature",
          worktreePath: taskFolder.root,
        }),
      );
      running.add(threadId);
      const call = (input: Record<string, unknown>) =>
        callWorktree("t3_worktree_status", input, threadScope(threadId));
      expect(yield* call({})).toMatchObject({
        attached: true,
        taskFolder: { root: taskFolder.root, repositories: [{ name: "api" }] },
      });
      const after = yield* call({ action: "add_repository", repositoryPath: web });
      expect(after).toMatchObject({
        taskFolder: { repositories: [{ name: "api" }, { name: "web" }] },
      });
      const webCheckout = NodePath.join(taskFolder.root, "web");
      expect(git(webCheckout, "symbolic-ref", "--short", "HEAD")).toBe("feature");
      expect(yield* call({ action: "add_repository" })).toMatchObject({
        code: "invalid_request",
        message: "add_repository needs `repositoryPath`.",
      });
      expect(yield* call({ action: "add_repository", repositoryPath: web })).toMatchObject({
        code: "invalid_request",
        message: "web already has a worktree in this thread.",
      });
    }),
  );
});
