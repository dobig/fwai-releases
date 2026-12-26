// fwai: agents read installed plugins' contracts and data, change data by compare-and-set, and
// stage new plugin revisions the owner approves.
import {
  FwaiPluginsToolInput,
  FwaiPluginsToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Fiber from "effect/Fiber";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FwaiPluginService from "../../../fwai/plugins/FwaiPluginService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/**
 * `McpSchema.EnabledWhen`: listed and searchable only while Labs → Plugins is on here. Discovery
 * only: FwaiPluginService refuses the calls too.
 */
const hiddenWhilePluginsOff = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.fwaiPlugins === true;
};

const PluginsTool = Tool.make("fwai_plugins", {
  description:
    "Plugins installed in this environment: single-file HTML apps the user opens in their desktop, web and phone clients, each with an optional key-value store the app shows live. Before reading or writing a plugin's data, `get` it: its `agentGuide` says how the data is used and its `kvSchema` gives the exact keys and the shape of each value. guide: how to build or create a plugin (manifest, permissions, the page's `window.fwai` API, sandbox and network limits, a working example); read it before you write a new plugin or change one's code. list: every plugin, with the tools sessions can call now. get: `pluginId`. kv_list: `pluginId`, optional `prefix`. kv_get: `pluginId`, `key`; a key that does not exist comes back `exists: false, revision: 0`. kv_set: `pluginId`, `key`, `value`, `expectedRevision`. kv_delete: `pluginId`, `key`, `expectedRevision`. `expectedRevision` is required: 0 for a new key, else the `revision` you just read; on a conflict, read the key again and decide with its current value. Data needs the plugin turned on and granted storage:kv. create_or_update: `manifest` and `indexHtml`, and `toolsJs` when the manifest declares `tools` (functions sessions call, see guide), build a new plugin or a new version of one; it only waits for the user to approve it in Settings → Plugins, and the version in use keeps running until then. set_enabled (`pluginId`, `enabled`) and remove (`pluginId`) work only on plugins an agent created. Create or change plugins and their data only when the user asks.",
  parameters: FwaiPluginsToolInput,
  success: FwaiPluginsToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    FwaiPluginService.FwaiPluginService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Plugins")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, hiddenWhilePluginsOff);

export const FwaiPluginsToolkit = Toolkit.make(PluginsTool);
