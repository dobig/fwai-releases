// fwai: the personal agent's window delegates into another local project.
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import { OrchestratorDispatchError } from "../Orchestrator.ts";
import type { ProjectStoreV2 } from "../ProjectStore.ts";

type DelegatedTaskRequest = Extract<
  OrchestrationV2Command,
  { readonly type: "delegated_task.request" }
>;

/**
 * The project a delegated child runs in when it is not its parent's: only the agent's window
 * names one, and it must be a live local project. Undefined keeps the parent's project.
 */
export const delegatedChildProject = (projects: ProjectStoreV2["Service"]) =>
  Effect.fn("fwai.agentWindowProject.delegatedChildProject")(function* (
    command: DelegatedTaskRequest,
    parentThread: Pick<OrchestrationV2AppThread, "projectId">,
  ) {
    const target = command.targetProjectId;
    if (target === undefined || target === parentThread.projectId) return undefined;
    const refuse = (cause: unknown) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    if (!isAgentWindowThreadId(command.parentThreadId)) {
      return yield* refuse("A delegated task runs in its parent thread's project.");
    }
    const project = yield* projects.get(target).pipe(Effect.mapError(refuse));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* refuse(`Project ${target} was not found.`);
    }
    return target;
  });

/** A child in another project starts at that project's root, or in the worktree prepared there. */
export const childWorkspaceFields = (targetProjectId: ProjectId | undefined) =>
  targetProjectId === undefined
    ? {}
    : { projectId: targetProjectId, branch: null, worktreePath: null };
