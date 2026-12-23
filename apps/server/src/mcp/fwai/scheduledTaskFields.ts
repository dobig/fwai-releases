// fwai: a scheduled task's model and workspace, as an agent sets them with `schedule_task`.
import {
  type FwaiScheduledTaskWorkspace,
  type ModelSelection,
  OrchestratorMcpFailure,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { providerOptionDescriptors, refuseAgentModePick } from "../delegatedTaskModes.ts";
import type { CallerLimits } from "../threadAccess.ts";

/** A model an agent picks for a task's runs: one this machine has, in options within its mode. */
export const check = Effect.fn("fwai.mcp.checkScheduledModel")(function* (
  providers: ReadonlyArray<ServerProvider>,
  limits: CallerLimits,
  input: { readonly modelSelection?: ModelSelection | undefined },
  existing?: Pick<ScheduledTask, "modelSelection">,
) {
  const { modelSelection } = input;
  const held = existing?.modelSelection;
  if (modelSelection === undefined) return;
  const provider = providers.find((entry) => entry.instanceId === modelSelection.instanceId);
  if (provider === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Provider ${modelSelection.instanceId} is not available here.`,
    });
  }
  yield* refuseAgentModePick({
    callerRuntimeMode: limits.runtimeMode,
    picked: modelSelection.options,
    descriptors: providerOptionDescriptors(provider),
    held: held?.instanceId === modelSelection.instanceId ? held.options : undefined,
  });
});

/** Whether a task's `workspace` puts its runs in the project root; undefined keeps upstream's. */
export const atRoot = (workspace: FwaiScheduledTaskWorkspace | undefined) =>
  workspace === undefined ? undefined : workspace === "project_root";

/** What a task summary shows of its runs' model and workspace. */
export const summaryFields = (task: ScheduledTask) => ({
  providerInstanceId: task.modelSelection.instanceId,
  model: task.modelSelection.model,
  ...(task.workspaceStrategy.type === "existing_worktree"
    ? {}
    : {
        workspace:
          task.workspaceStrategy.type === "root"
            ? ("project_root" as const)
            : ("worktree" as const),
      }),
});
