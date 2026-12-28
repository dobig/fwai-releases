// fwai: `delegate_task` from the personal agent's window into another local project, against
// real projects and real Git repositories.
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  NodeId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import { requestThreadId, workThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../OrchestratorMcpService.ts";
import { asParentIn } from "./agentWindowDelegation.ts";

const windowId = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000001");
const childThreadId = ThreadId.make("thread:window-child");
const parentRunId = RunId.make("run:window");
const parentNodeId = NodeId.make("node:window-root");
const taskId = NodeId.make("node:window-task");
const agentProject = ProjectId.make("project:agent");
const codexInstanceId = ProviderInstanceId.make("codex");

const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:window"),
  requestNamespace: `provider-session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider-session:${threadId}`,
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const codex: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-24T00:00:00.000Z",
  models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.never,
};

let callerMode: RuntimeMode = "approval-required";
/** The call was accepted before: this one is its retry. */
let repeated = false;
/** The call was accepted by another one just now, after this one looked. */
let raced = false;
/** The calling run holds a message of the user's own. */
let answersUser = true;

const SAID_AT = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");

const parentProjection = (threadId: ThreadId, delegated: boolean) =>
  ({
    thread: {
      id: threadId,
      projectId: agentProject,
      title: "Agent",
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      runtimeMode: callerMode,
      interactionMode: "default",
      // The window's own checkout, which a child in another project never inherits.
      branch: "notes",
      worktreePath: "/work/agent-notes",
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    },
    runs: [
      {
        id: parentRunId,
        ordinal: 1,
        status: "running",
        rootNodeId: parentNodeId,
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      },
    ],
    contextTransfers: [],
    messages: answersUser ? [{ id: "message:user", createdBy: "user", createdAt: SAID_AT }] : [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
    subagents: delegated
      ? [
          {
            id: taskId,
            threadId,
            origin: "app_owned",
            childThreadId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
            result: null,
          },
        ]
      : [],
  }) as unknown as OrchestrationV2ThreadProjection;

interface Recorded {
  readonly commands: Array<OrchestrationV2ServerCommand>;
  readonly enabledChecks: Array<ProjectId>;
}

/** The real service over real projects and Git; only the window's thread records are given. */
const layerFor = (callerId: ThreadId, recorded: Recorded) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(ProviderRegistryMock.layer([codex])),
    Layer.provide(ProviderAdapterRegistry.layerFromAdapters([codexAdapter])),
    Layer.provide(
      Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.sync(() => repeated),
            isProviderInstanceEnabledForProject: ({ projectId }) =>
              Effect.sync(() => {
                recorded.enabledChecks.push(projectId);
                return true;
              }),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === callerId
                  ? parentProjection(callerId, recorded.commands.length > 0)
                  : ({
                      ...parentProjection(childThreadId, false),
                      thread: {
                        id: childThreadId,
                        title: "Child",
                        providerInstanceId: codexInstanceId,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                      runs: [],
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                recorded.commands.push(command);
                return {
                  sequence: 1,
                  ...(raced ? { replayed: true } : {}),
                  storedEvents: [
                    {
                      event: {
                        type: "subagent.updated",
                        payload: parentProjection(callerId, true).subagents[0],
                      },
                    },
                  ],
                } as never;
              }),
          }),
        ),
      ),
    ),
  );

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "fwai-agent-window-delegation-",
  name: "fwai-agent-window-delegation",
});

let fixtures = 0;

/** Projects in Git repositories made for the test, each only when a test asks for it. */
const fixture = Effect.gen(function* () {
  // The layer, and so its projects, outlive each test; its folders do not.
  const fixtureRun = ++fixtures;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-agent-window-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git.execute({ operation: "agent-window-delegation-test", cwd, args });
  const repository = Effect.fnUntraced(function* (
    name: string,
    branch: string,
    commit: boolean = true,
  ) {
    const folder = path.join(tmp, name);
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    yield* run(folder, "init", "-b", branch);
    if (!commit) return folder;
    yield* run(folder, "config", "user.email", "agent-window@example.test");
    yield* run(folder, "config", "user.name", "Agent window");
    yield* fileSystem.writeFileString(path.join(folder, "README.md"), `${name}\n`);
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
    return folder;
  });
  const project = Effect.fnUntraced(function* (name: string, workspaceRoot: string) {
    const projectId = ProjectId.make(`project:${name}-${fixtureRun}`);
    yield* projects.create({
      commandId: CommandId.make(`command:create:${name}-${fixtureRun}`),
      projectId,
      title: name,
      workspaceRoot,
    });
    return projectId;
  });

  return {
    /** Cloned from a remote, its folder on a feature branch: the child must still start from trunk. */
    remote: Effect.gen(function* () {
      const origin = yield* repository("origin", "trunk");
      const cloned = path.join(tmp, "remote");
      yield* run(tmp, "clone", origin, cloned);
      yield* run(cloned, "checkout", "-b", "feature");
      return yield* project("remote", cloned);
    }),
    local: (branch: string) =>
      Effect.flatMap(repository(branch, branch), (folder) => project(branch, folder)),
    /** `git init` and nothing committed: no commit for a worktree to start from. */
    unborn: Effect.flatMap(repository("unborn", "main", false), (folder) =>
      project("unborn", folder),
    ),
  };
});

const delegate = (callerId: ThreadId, input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const recorded: Recorded = { commands: [], enabledChecks: [] };
    const result = yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service
        .delegateTask(scopeOf(callerId), {
          task: "Fix the build.",
          mode: "async",
          clientRequestId: "window-task",
          ...input,
        })
        .pipe(Effect.result);
    }).pipe(
      Effect.provide(layerFor(callerId, recorded)),
      Effect.provideService(PersonalAgentService.PersonalAgentService, {
        currentWindow: Effect.succeed(windowId),
      } as PersonalAgentService.PersonalAgentService["Service"]),
    );
    const command = recorded.commands[0] as
      | (OrchestrationV2ServerCommand & {
          readonly targetProjectId?: ProjectId;
          readonly workspaceStrategy?: unknown;
          readonly runtimeMode?: string;
          readonly task?: string;
        })
      | undefined;
    return { result, command, ...recorded };
  });

// Real `git` subprocesses: wall clock, not the test clock.
it.layer(layerBase, { excludeTestServices: true })(
  "fwai: delegate_task from the agent window into another repository",
  (it) => {
    it.effect("a worktree starts from that project's remote default branch", () =>
      Effect.gen(function* () {
        const remote = yield* (yield* fixture).remote;
        const { result, command, enabledChecks } = yield* delegate(windowId, {
          target: { projectId: remote, driverKind: "codex" },
          isolation: "worktree",
        });
        assert.strictEqual(result._tag, "Success");
        assert.strictEqual(command?.targetProjectId, remote);
        assert.deepStrictEqual(command?.workspaceStrategy, {
          type: "worktree",
          baseRef: "origin/trunk",
          startFromOrigin: true,
        });
        // Its provider must be enabled for that project, not the window's.
        assert.deepStrictEqual(enabledChecks, [remote]);
        // Permissions follow the window's.
        assert.strictEqual(command?.runtimeMode, "approval-required");
      }),
    );

    it.effect("with no remote, a worktree starts from the local default branch", () =>
      Effect.gen(function* () {
        const { local } = yield* fixture;
        const onMaster = yield* delegate(windowId, {
          target: { projectId: yield* local("master") },
          isolation: "worktree",
        });
        assert.deepStrictEqual(onMaster.command?.workspaceStrategy, {
          type: "worktree",
          baseRef: "master",
          startFromOrigin: false,
        });
        // Neither main nor master: the branch its folder has checked out.
        const onDevelop = yield* delegate(windowId, {
          target: { projectId: yield* local("develop") },
          isolation: "worktree",
        });
        assert.deepStrictEqual(onDevelop.command?.workspaceStrategy, {
          type: "worktree",
          baseRef: "HEAD",
          startFromOrigin: false,
        });
      }),
    );

    it.effect("a repository with no commit is a clear error, and nothing starts", () =>
      Effect.gen(function* () {
        const { result, commands } = yield* delegate(windowId, {
          target: { projectId: yield* (yield* fixture).unborn },
          isolation: "worktree",
        });
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.strictEqual(result.failure.code, "invalid_request");
          assert.include(result.failure.message, "it has none");
        }
        assert.lengthOf(commands, 0);
      }),
    );

    it.effect("shared runs at that project's root", () =>
      Effect.gen(function* () {
        const remote = yield* (yield* fixture).remote;
        const { result, command } = yield* delegate(windowId, {
          target: { projectId: remote },
          isolation: "shared",
        });
        assert.strictEqual(result._tag, "Success");
        assert.strictEqual(command?.targetProjectId, remote);
        assert.isUndefined(command?.workspaceStrategy);
      }),
    );
  },
);

// Refused or unchanged before any project folder is read.
it.layer(layerBase)("fwai: delegate_task that stays in the caller's project", (it) => {
  it.effect("without another project nothing changes", () =>
    Effect.gen(function* () {
      for (const target of [{}, { target: { projectId: agentProject } }]) {
        const { result, command } = yield* delegate(windowId, target);
        assert.strictEqual(result._tag, "Success");
        assert.notProperty(command, "targetProjectId");
        assert.isUndefined(command?.workspaceStrategy);
      }
    }),
  );

  it.effect("the window's tasks start in Auto, or lower, unless the call names a mode", () =>
    Effect.gen(function* () {
      const ordinary = ThreadId.make("thread:ordinary");
      const started = (caller: ThreadId, mode: RuntimeMode, runtimeMode?: string) =>
        Effect.gen(function* () {
          callerMode = mode;
          const { command, result } = yield* delegate(
            caller,
            runtimeMode === undefined ? {} : { runtimeMode },
          );
          const answered = result._tag === "Success" ? result.success.runtimeMode : result.failure;
          return [command?.runtimeMode, answered];
        });
      assert.deepEqual(yield* started(windowId, "full-access"), ["auto", "auto"]);
      assert.deepEqual(yield* started(windowId, "full-access", "inherit"), ["auto", "auto"]);
      assert.deepEqual(yield* started(windowId, "full-access", "full-access"), [
        "full-access",
        "full-access",
      ]);
      // Under an administrator's limit the window, and so its tasks, are lower.
      assert.deepEqual(yield* started(windowId, "auto-accept-edits"), [
        "auto-accept-edits",
        "auto-accept-edits",
      ]);
      assert.deepEqual(yield* started(ordinary, "full-access"), ["full-access", undefined]);
    }).pipe(Effect.ensuring(Effect.sync(() => void (callerMode = "approval-required")))),
  );

  it.effect("a retry gives back no permission and no thread the user took since", () =>
    Effect.gen(function* () {
      callerMode = "full-access";
      const grants: Array<string> = [];
      const opened: Array<string> = [];
      const attempt = Effect.fnUntraced(
        function* (retry: boolean) {
          repeated = retry;
          grants.length = 0;
          opened.length = 0;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = { ...scopeOf(windowId), fwaiRun: { runId: parentRunId } };
          const target = { providerInstanceId: codexInstanceId };
          yield* service.delegateTask(scope, {
            task: "Fix the build.",
            mode: "async",
            clientRequestId: "again",
            runtimeMode: "approval-required",
            approveForUser: true,
          });
          yield* service.createThreads(scope, {
            clientRequestId: "again",
            threads: [{ title: "Docs", target }],
          });
          return { grants: grants.length, opened: opened.length };
        },
        (effect) =>
          effect.pipe(
            Effect.provide(layerFor(windowId, { commands: [], enabledChecks: [] })),
            Effect.provideService(PersonalAgentService.PersonalAgentService, {
              currentWindow: Effect.succeed(windowId),
              openedThread: () => Effect.undefined,
              setTaskGrant: (id: string) => Effect.sync(() => void grants.push(id)),
              recordOpenedThread: ({ threadId }: { readonly threadId: string }) =>
                Effect.sync(() => void opened.push(threadId)),
            } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
          ),
      );
      assert.deepEqual(yield* attempt(false), { grants: 1, opened: 1 });
      // Its thread is gone since, so nothing but the receipt says it was made.
      assert.deepEqual(yield* attempt(true), { grants: 0, opened: 0 });
      raced = true;
      assert.deepEqual(yield* attempt(false), { grants: 0, opened: 0 });
      // A retry only asks for the answer it lost, so it needs no word of the user's.
      answersUser = false;
      assert.deepEqual(yield* attempt(true), { grants: 0, opened: 0 });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(attempt(false))));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          callerMode = "approval-required";
          repeated = false;
          raced = false;
          answersUser = true;
        }),
      ),
    ),
  );

  it.effect("the window's briefs say where the work was discussed", () =>
    Effect.gen(function* () {
      const fromWindow = yield* delegate(windowId, {});
      assert.match(fromWindow.command?.task ?? "", /^Fix the build\.\n/u);
      assert.include(fromWindow.command?.task ?? "", windowId);
      const ordinary = yield* delegate(ThreadId.make("thread:ordinary"), {});
      assert.strictEqual(ordinary.command?.task, "Fix the build.");
    }),
  );

  it.effect("a project that is not here is a clear error, not the agent's project", () =>
    Effect.gen(function* () {
      const { result, commands } = yield* delegate(windowId, {
        target: { projectId: "project:missing" },
        isolation: "worktree",
      });
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.strictEqual(result.failure.code, "invalid_request");
        assert.include(result.failure.message, "Project project:missing was not found.");
      }
      assert.lengthOf(commands, 0);
    }),
  );

  it.effect.each([
    ["an ordinary thread", ThreadId.make("thread:ordinary")],
    ["a colleague's request thread", requestThreadId("00000000-0000-4000-8000-000000000002")],
    ["a request's work thread", workThreadId("00000000-0000-4000-8000-000000000003")],
    ["the window's own task", childThreadId],
  ] as const)("%s still runs only in its own project", ([, callerId]) =>
    Effect.gen(function* () {
      const { result, commands } = yield* delegate(callerId, {
        target: { projectId: "project:elsewhere" },
      });
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.include(result.failure.message, "A local task runs in this thread's project.");
      }
      assert.lengthOf(commands, 0);
    }),
  );
});

describe("fwai: the window's child in another project", () => {
  it("sees that project at its root, with none of the window's checkout", () => {
    const parent = parentProjection(windowId, false);
    const child = asParentIn(parent, {
      id: ProjectId.make("project:b"),
      workspaceRoot: "/work/b",
    });
    assert.strictEqual(child.thread.projectId, "project:b");
    assert.isNull(child.thread.branch);
    assert.isNull(child.thread.worktreePath);
    assert.strictEqual(asParentIn(parent, undefined), parent);
  });
});
