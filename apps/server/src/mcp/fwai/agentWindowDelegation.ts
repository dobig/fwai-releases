// fwai: the personal agent's window hands work to a child in another local project.
import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpRuntimeMode,
  type ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";

import { narrowerRuntimeMode } from "../../orchestration-v2/fwai/fwaiRuntimePolicy.ts";
import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { modeUnderRun } from "./callerRun.ts";
import { isCurrentAgentWindow } from "./currentAgentWindow.ts";

interface TargetProject {
  readonly id: ProjectId;
  readonly workspaceRoot: string;
}

/**
 * The project a local `delegate_task` names when it is not the caller's: only the agent's window
 * may name one, and it must exist here. Undefined keeps the caller's project.
 */
export const otherProject = <P extends TargetProject, E>(
  parent: Pick<OrchestrationV2ThreadProjection, "thread">,
  projectId: ProjectId | undefined,
  requireProject: (projectId: ProjectId) => Effect.Effect<P, E>,
): Effect.Effect<P | undefined, E | OrchestratorMcpFailure> =>
  projectId === undefined || projectId === parent.thread.projectId
    ? Effect.undefined
    : isAgentWindowThreadId(parent.thread.id)
      ? requireProject(projectId)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "A local task runs in this thread's project. Omit target.projectId, or pass target.environmentId to run it in that environment's project.",
          }),
        );

/**
 * The caller as its child in `project` sees it: that project, at its root. Provider, model and
 * mode checks then read that project's folder and settings, and a worktree is made there.
 */
export const asParentIn = <P extends Pick<OrchestrationV2ThreadProjection, "thread">>(
  parent: P,
  project: TargetProject | undefined,
): P =>
  project === undefined
    ? parent
    : {
        ...parent,
        thread: { ...parent.thread, projectId: project.id, branch: null, worktreePath: null },
      };

/**
 * What a `delegate_task` child of the agent's window starts from: Auto when the call names no mode,
 * since the window itself is in full access. A mode it names keeps the window's own as its limit.
 */
export const taskParentMode = Effect.fn("fwai.mcp.agentWindowDelegation.taskParentMode")(function* (
  threadId: string,
  mode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
) {
  const named = requested !== undefined && requested !== "inherit";
  return named || !(yield* isCurrentAgentWindow(threadId))
    ? mode
    : narrowerRuntimeMode(mode, "auto");
});

/** The same for a top-level thread a run starts, within that run's own limit. */
export const launchMode = (
  caller: { readonly id: string; readonly runtimeMode: RuntimeMode },
  scope: Parameters<typeof modeUnderRun>[1],
  requested: OrchestratorMcpRuntimeMode | undefined,
) => taskParentMode(caller.id, modeUnderRun(caller.runtimeMode, scope), requested);

/**
 * The brief with a line on where the work was discussed, for a task of the agent's window: a
 * fallback for what the brief left out.
 */
export const taskBrief = Effect.fn("fwai.mcp.agentWindowDelegation.taskBrief")(function* (
  threadId: string,
  task: string,
) {
  if (!(yield* isCurrentAgentWindow(threadId))) return task;
  return agentFacingMcpText(
    `${task}\n\n(This work was discussed in thread ${threadId}. If this brief lacks something you need, read it there with t3_thread_read or find it with t3_thread_search and that threadId. What concerns other work there is not for you.)`,
  );
});

/** The mode a window's new task runs in, for the result of `delegate_task`. */
export const withTaskMode = Effect.fn("fwai.mcp.agentWindowDelegation.withTaskMode")(function* <
  Result extends object,
>(threadId: string, runtimeMode: RuntimeMode, result: Result) {
  return (yield* isCurrentAgentWindow(threadId)) ? { ...result, runtimeMode } : result;
});

const CONVENTIONAL_DEFAULT_BRANCHES = ["main", "master"];

/**
 * A worktree in another project starts from its remote's default branch, freshly fetched, or with
 * no remote from its local default branch; never from the caller's commit, which it lacks.
 */
export const defaultBranchWorktree = (git: GitVcsDriver.GitVcsDriver["Service"]) =>
  Effect.fn("fwai.mcp.agentWindowDelegation.worktree")(function* ({
    workspaceRoot,
  }: TargetProject) {
    const refExists = (revision: string) =>
      git.resolveCommit({ cwd: workspaceRoot, revision }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    const remote = yield* git
      .resolvePrimaryRemoteName(workspaceRoot)
      .pipe(Effect.orElseSucceed(() => null));
    if (remote !== null) {
      const remoteDefault = yield* git
        .resolveDefaultBranchName(workspaceRoot, remote)
        .pipe(Effect.orElseSucceed(() => null));
      for (const branch of remoteDefault === null
        ? CONVENTIONAL_DEFAULT_BRANCHES
        : [remoteDefault, ...CONVENTIONAL_DEFAULT_BRANCHES]) {
        if (yield* refExists(`refs/remotes/${remote}/${branch}`)) {
          return {
            type: "worktree" as const,
            baseRef: `${remote}/${branch}`,
            startFromOrigin: true,
          };
        }
      }
    }
    for (const branch of CONVENTIONAL_DEFAULT_BRANCHES) {
      if (yield* refExists(`refs/heads/${branch}`)) {
        return { type: "worktree" as const, baseRef: branch, startFromOrigin: false };
      }
    }
    // A local repository whose default has another name: the branch its folder has checked out.
    // With no commit there (or no repository left), say so now rather than from preparation.
    if (!(yield* refExists("HEAD"))) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Isolation "worktree" needs a commit in ${workspaceRoot} to start from, and it has none. Use isolation "shared" to work in that project's folder.`,
      });
    }
    return { type: "worktree" as const, baseRef: "HEAD", startFromOrigin: false };
  });
