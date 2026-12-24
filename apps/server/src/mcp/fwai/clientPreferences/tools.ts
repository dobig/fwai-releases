// fwai: the AI reads and changes the preferences of the owner's clients (dobig/fwai_code#634).
import {
  FwaiClientPreferencesReadInput,
  FwaiClientPreferencesReadResult,
  FwaiClientPreferencesUpdateInput,
  FwaiClientPreferencesUpdateResult,
  FwaiClientActionError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiClientPreferences from "../../../fwai/clientPreferences/FwaiClientPreferences.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const FWAI_CLIENT_PREFERENCES_READ_TOOL = "fwai_client_preferences_read";
export const FWAI_CLIENT_PREFERENCES_UPDATE_TOOL = "fwai_client_preferences_update";

const shared = {
  failure: Schema.Union([FwaiClientActionError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    FwaiClientPreferences.FwaiClientPreferences,
    FwaiClientActions.FwaiClientActions,
  ],
};

const ClientPreferencesReadTool = Tool.make(FWAI_CLIENT_PREFERENCES_READ_TOOL, {
  ...shared,
  description:
    "Read the user's app preferences: by default (`target: current`) what the app the user sent this message from has in effect now; `target: all`: what each connected web, desktop and mobile app reports and what this environment pushes to them. Without `keys`, also every key `fwai_client_preferences_update` can set. Not this thread's settings.",
  parameters: FwaiClientPreferencesReadInput,
  success: FwaiClientPreferencesReadResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ClientPreferencesUpdateTool = Tool.make(FWAI_CLIENT_PREFERENCES_UPDATE_TOOL, {
  ...shared,
  description:
    "Change the user's app preferences when the user asks, not this thread's settings. By default (`target: current`) only in the app the user sent this message from, now: it answers what that app has in effect and the `rejected` keys it did not take (another kind of app's block, or invalid). `target: all`: pushes to every web, desktop and mobile app of the user, each adopting it once when it next connects; not the phone's `liveActivitiesEnabled`, set only from the phone with `target: current`. Give `key: value` pairs in the block that holds each key; `fwai_client_preferences_read` lists keys and values. The environment's theme and sidebar row layout: `t3_theme_set`. Below full access, or from a delegated task, the user confirms each call first (a scheduled run then fails); never in plan mode.",
  parameters: FwaiClientPreferencesUpdateInput,
  success: FwaiClientPreferencesUpdateResult,
}).annotate(Tool.Destructive, true);

export const ClientPreferencesToolkit = Toolkit.make(
  ClientPreferencesReadTool,
  ClientPreferencesUpdateTool,
);
