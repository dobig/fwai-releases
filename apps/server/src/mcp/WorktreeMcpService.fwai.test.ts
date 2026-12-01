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

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";

// fwai (#20): a worktree handoff a collaborator's run makes queues its continuation for that
// collaborator, so the next run keeps acting for them.

const threadId = ThreadId.make("thread-worktree-acting");
const projectId = ProjectId.make("project-worktree-acting");

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-worktree-acting"),
  requestNamespace: "provider-session-worktree-acting",
  thread: {
    threadId,
    providerSessionId: "provider-session-worktree-acting",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities: new Set(["worktree"]),
  issuedAt: 1,
};

const projection = (actingAccountId: string | undefined) =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Handoff",
      branch: null,
      worktreePath: null,
      archivedAt: null,
      deletedAt: null,
    },
    runs: [
      {
        id: RunId.make("run-worktree-acting"),
        ordinal: 1,
        status: "running",
        ...(actingAccountId === undefined ? {} : { actingAccountId }),
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;

const handoff = (actingAccountId: string | undefined) => {
  const dispatch = vi.fn((_: unknown) => Effect.succeed({ sequence: 1, storedEvents: [] }));
  const layer = WorktreeMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch,
          getThreadRecords: () => Effect.succeed(projection(actingAccountId)),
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
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" } as const),
        }),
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
    yield* service.handoff(scope, { branch: "feature/continue", continuationPrompt: "Go on." });
    return dispatch.mock.calls.map(([command]) => command as Record<string, unknown>);
  }).pipe(Effect.provide(layer));
};

it.effect("queues a collaborator's handoff continuation for that collaborator", () =>
  Effect.gen(function* () {
    const [binding] = yield* handoff("gateway-user-1");
    expect(binding).toMatchObject({
      type: "thread.metadata.update",
      continuation: { text: "Go on." },
      continuationActingAccountId: "gateway-user-1",
    });
  }),
);

it.effect("leaves the owner's handoff continuation without an acting account", () =>
  Effect.gen(function* () {
    const [binding] = yield* handoff(undefined);
    expect(binding).toMatchObject({ type: "thread.metadata.update" });
    expect(binding).not.toHaveProperty("continuationActingAccountId");
  }),
);
