import { expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import * as WorktreeMcpService from "../WorktreeMcpService.ts";

// R116: a handoff's continuation in the new worktree keeps the asking run's ceiling and account,
// and the project's setup script runs for it only at Full access under that ceiling.

const threadId = ThreadId.make("thread-worktree-ceiling");
const projectId = ProjectId.make("project-worktree-ceiling");
const collaborator = {
  actingAccountId: "account:bob",
  runtimeModeCeiling: "approval-required",
} as const;

const scope = (
  fwaiRun?: McpInvocationContext.McpInvocationScope["fwaiRun"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-worktree-ceiling"),
  requestNamespace: "provider-session-worktree-ceiling",
  thread: {
    threadId,
    providerSessionId: "provider-session-worktree-ceiling",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities: new Set(["worktree"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});

/** The owner's full-access thread, with `run` running. */
const projection = (run: Partial<typeof collaborator>) =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Handoff",
      branch: null,
      worktreePath: null,
      archivedAt: null,
      deletedAt: null,
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    runs: [{ id: RunId.make("run-worktree-ceiling"), ordinal: 1, status: "running", ...run }],
  }) as unknown as OrchestrationV2ThreadProjection;

const handoff = (
  run: Partial<typeof collaborator>,
  fwaiRun?: McpInvocationContext.McpInvocationScope["fwaiRun"],
) => {
  const dispatch = vi.fn((_: unknown) => Effect.succeed({ sequence: 1, storedEvents: [] }));
  const setupRuns = vi.fn(() => Effect.succeed({ status: "no-script" } as const));
  const layer = WorktreeMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch,
          getThreadRecords: () => Effect.succeed(projection(run)),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Project",
              workspaceRoot: "/repo/project",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            } as Project),
        }),
        ServerSettings.layerTest({ newWorktreesStartFromOrigin: false }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          listRefs: () =>
            Effect.succeed({
              refs: [],
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: 0,
            }),
          listLocalBranchNames: () => Effect.succeed(["dev"]),
          localStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: false,
              refName: "dev",
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
          createWorktree: (input: { readonly newRefName?: string | undefined }) =>
            Effect.succeed({
              worktree: {
                path: `/worktrees/project/${input.newRefName}`,
                refName: input.newRefName ?? "detached",
              },
            }),
          removeWorktree: () => Effect.void,
          deleteLocalBranch: () => Effect.void,
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({ runForThread: setupRuns }),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(null),
          find: () => Effect.succeed(null),
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshStatus: () => Effect.die("unused"),
        }),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    yield* service.handoff(scope(fwaiRun), {
      branch: "feature/continue",
      continuationPrompt: "Go on.",
    });
    const [binding] = dispatch.mock.calls.map(([command]) => command as Record<string, unknown>);
    return { binding, setupScriptRan: setupRuns.mock.calls.length > 0 };
  }).pipe(Effect.provide(layer));
};

it.effect.each([
  ["a collaborator's run", collaborator, undefined],
  // R118: the owner's run is the active one, but the credential still carries the collaborator's.
  ["the owner's run on a credential a collaborator's run used", {}, collaborator],
] as const)(
  "a handoff from %s continues under its ceiling, without the setup script",
  ([, run, fwaiRun]) =>
    Effect.gen(function* () {
      const { binding, setupScriptRan } = yield* handoff(run, fwaiRun);
      expect(binding).toMatchObject({
        type: "thread.metadata.update",
        continuation: { text: "Go on." },
        continuationActingAccountId: "account:bob",
        continuationRuntimeModeCeiling: "approval-required",
      });
      expect(setupScriptRan).toBe(false);
    }),
);

it.effect("the owner's own handoff continues unbounded and runs the setup script", () =>
  Effect.gen(function* () {
    const { binding, setupScriptRan } = yield* handoff({});
    expect(binding).not.toHaveProperty("continuationActingAccountId");
    expect(binding).not.toHaveProperty("continuationRuntimeModeCeiling");
    expect(setupScriptRan).toBe(true);
  }),
);
