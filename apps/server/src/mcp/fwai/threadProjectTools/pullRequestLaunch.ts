// fwai: `t3_thread_launch` on a pull request: its head checked out as the new thread's workspace,
// as the UI's pull request dialog does, before the launch binds to it.
import {
  type McpThreadLaunchPullRequestStrategy,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as FwaiGitActions from "../../../git/fwai/GitActions.ts";
import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as VcsStatusBroadcaster from "../../../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";

export const dependencies = [
  GitWorkflowService.GitWorkflowService,
  TaskFolders.TaskFolders,
  ProjectService.ProjectService,
  VcsStatusBroadcaster.VcsStatusBroadcaster,
  Path.Path,
] as const;

const refused = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `${error.message} No thread was created.`,
  });

/**
 * The workspace a launch on `strategy` binds. No thread id goes to the checkout, so it runs no
 * setup script: the launch runs it for the new worktree, only for a caller in Full access.
 */
export const workspace = Effect.fn("mcp.fwai.pullRequestWorkspace")(function* (
  project: { readonly workspaceRoot: string } | undefined,
  strategy: McpThreadLaunchPullRequestStrategy,
) {
  if (project === undefined)
    return { type: "root" } satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
  const prepared = yield* FwaiGitActions.preparePullRequestThread({
    cwd: project.workspaceRoot,
    reference: strategy.reference,
    mode: strategy.mode ?? "worktree",
  }).pipe(Effect.mapError(refused));
  return (
    prepared.worktreePath === null
      ? { type: "root", branch: prepared.branch }
      : { type: "existing_worktree", worktreePath: prepared.worktreePath, branch: prepared.branch }
  ) satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
});
