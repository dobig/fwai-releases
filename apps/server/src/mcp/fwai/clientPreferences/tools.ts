// fwai: the AI reads and changes the preferences of the owner's clients (dobig/fwai_code#634).
import {
  FwaiClientPreferencesReadInput,
  FwaiClientPreferencesReadResult,
  FwaiClientPreferencesUpdateInput,
  FwaiClientPreferencesUpdateResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientPreferences from "../../../fwai/clientPreferences/FwaiClientPreferences.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const FWAI_CLIENT_PREFERENCES_READ_TOOL = "fwai_client_preferences_read";
export const FWAI_CLIENT_PREFERENCES_UPDATE_TOOL = "fwai_client_preferences_update";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    FwaiClientPreferences.FwaiClientPreferences,
  ],
};

const ClientPreferencesReadTool = Tool.make(FWAI_CLIENT_PREFERENCES_READ_TOOL, {
  ...shared,
  description:
    "Read the app preferences of every web, desktop and mobile client the user has connected to this environment: the values each connected client has in effect now, what this environment pushes to them, and, without `keys`, every key `fwai_client_preferences_update` can set. Environment-wide, not this thread's settings.",
  parameters: FwaiClientPreferencesReadInput,
  success: FwaiClientPreferencesReadResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ClientPreferencesUpdateTool = Tool.make(FWAI_CLIENT_PREFERENCES_UPDATE_TOOL, {
  ...shared,
  description:
    "Change the user's app preferences on every web, desktop and mobile client connected to this environment, not only this thread, when the user asks. Give `key: value` pairs in the block that holds each key; `fwai_client_preferences_read` lists the keys and current values. Each client adopts a pushed value once, now or when it next connects, and the user may change it back there. Web and mobile values are checked by each client; read again to confirm. To undo, push the earlier value. The environment's theme and sidebar row layout: `t3_theme_set`. Live full-access or default caller thread only.",
  parameters: FwaiClientPreferencesUpdateInput,
  success: FwaiClientPreferencesUpdateResult,
}).annotate(Tool.Destructive, true);

export const ClientPreferencesToolkit = Toolkit.make(
  ClientPreferencesReadTool,
  ClientPreferencesUpdateTool,
);
