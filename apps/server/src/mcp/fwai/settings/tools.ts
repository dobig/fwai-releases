// fwai: agents read and change this environment's server settings.
import {
  FwaiSettingsReadInput,
  FwaiSettingsReadResult,
  FwaiSettingsUpdateInput,
  FwaiSettingsUpdateResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    Project.ProjectService,
  ],
};

const SettingsReadTool = Tool.make("fwai_settings_read", {
  ...shared,
  description:
    "Read this whole environment's server settings, as on the Settings page: models, branches and PRs, thread lifecycle, permission defaults, worktrees and storage, background work, experiments, MCP and skills, remote access, speech, usage, observability, environment name and icon. Returns each writable field's value and JSON Schema. With `projectId`, the values that project uses and the overrides it stores. Not this thread's own model or modes: `t3_thread_configure`.",
  parameters: FwaiSettingsReadInput,
  success: FwaiSettingsReadResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SettingsUpdateTool = Tool.make("fwai_settings_update", {
  ...shared,
  description:
    "Change this whole environment's server settings, for every thread and client here, only when the user asks. `settings` maps field names from `fwai_settings_read` to new values; omitted fields stay. With `projectId`, change only that project's overrides; `reset` lists overrides to drop so they inherit. Not this thread's model or modes: `t3_thread_configure`. Below full access, or for a setting that decides what agents may do, the user confirms each call first (a scheduled run then fails); never in plan mode.",
  parameters: FwaiSettingsUpdateInput,
  success: FwaiSettingsUpdateResult,
}).annotate(Tool.Destructive, true);

export const FwaiSettingsToolkit = Toolkit.make(SettingsReadTool, SettingsUpdateTool);
