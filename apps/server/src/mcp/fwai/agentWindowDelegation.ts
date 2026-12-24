// fwai: the personal agent's window hands work to a child in another local project.
import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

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
