// fwai: `t3_worktree_status`: this thread's worktree as upstream reports it,
// with its multi-repository task folder, and `add_repository` to give one more of the project's
// tracked Git folders a worktree there, as the thread's repository section does.
import { type McpWorktreeStatusInput, WorktreeMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { required } from "./required.ts";

export const dependencies = [TaskFolders.TaskFolders] as const;

const failed = (error: { readonly detail: string }) =>
  new WorktreeMcpFailure({ code: "invalid_request", message: error.detail });

const withTaskFolder = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const service = yield* WorktreeMcpService.WorktreeMcpService;
  const status = yield* service.status(scope);
  if (status.worktreePath === null) return status;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const taskFolder = yield* taskFolders
    .find(status.worktreePath)
    .pipe(Effect.orElseSucceed(() => null));
  // A single checkout has no task folder; its status stays as upstream's.
  return taskFolder === null ? status : { ...status, taskFolder };
});

export const handler = McpToolAccess.either(
  (input: McpWorktreeStatusInput) => (input.action ?? "status") === "status",
  McpToolAccess.readsAsCaller(() => withTaskFolder),
  McpToolAccess.actsAsCaller((input: McpWorktreeStatusInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_worktree_status");
      const taskFolders = yield* TaskFolders.TaskFolders;
      yield* taskFolders
        .addRepository({
          threadId: caller.thread.threadId,
          repositoryPath: yield* required(input, "repositoryPath"),
          ...(input.startFromOrigin === undefined
            ? {}
            : { startFromOrigin: input.startFromOrigin }),
        })
        .pipe(Effect.mapError(failed));
      return yield* withTaskFolder;
    }),
  ),
);
