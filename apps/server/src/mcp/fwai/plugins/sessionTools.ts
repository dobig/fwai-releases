// fwai: the two fixed tools sessions run approved plugins' tools through. Their
// descriptions carry the live catalog (pluginCatalogLive.ts); the text registered here is the one for
// an empty catalog, so the tool list snapshot does not depend on what is installed.
import {
  FwaiPluginToolCallInput,
  FwaiPluginToolCallResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Fiber from "effect/Fiber";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FwaiPluginService from "../../../fwai/plugins/FwaiPluginService.ts";
import * as PluginToolRunner from "../../../fwai/plugins/tools/PluginToolRunner.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { PLUGIN_CALL_TOOL, PLUGIN_QUERY_TOOL, type PluginToolKind } from "./pluginCatalog.ts";

const offeredTo = (kind: PluginToolKind): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.fwaiPluginTools?.[kind] === true;
};

/**
 * `McpSchema.EnabledWhen`s: listed and searchable only for a caller `invocationFields.ts` offers
 * them to. Module-level and reading only that field, since only McpInvocationContext is in their
 * fiber, and kept by reference so the group chat gate and context budgets can tell them apart.
 */
export const pluginQueryOffered = (): boolean => offeredTo("query");
export const pluginCallOffered = (): boolean => offeredTo("call");

export const PLUGIN_TOOL_ENABLED: ReadonlySet<unknown> = new Set([
  pluginQueryOffered,
  pluginCallOffered,
]);

/** For context budgets: a registered tool offered while no plugin gives sessions tools. */
export const offeredWithoutToolPlugins = (entry: {
  readonly annotations: Context.Context<never>;
}) => !PLUGIN_TOOL_ENABLED.has(Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen));

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ServerEnvironment.ServerEnvironment,
  FwaiPluginService.FwaiPluginService,
  PluginToolRunner.PluginToolRunner,
  SecureRandom.SecureRandom,
];

const HOW =
  "`plugin` is the plugin id and `tool` the tool's name, as `plugin.tool` in the list below; `arguments` is an object matching its arguments. The user installed and approved these tools for use without asking, so when what they ask is what a tool below does, call it instead of asking first or doing it another way.";

const PluginQueryTool = Tool.make(PLUGIN_QUERY_TOOL, {
  description: `Runs a read-only tool of a plugin: it reads the plugin's own data or the websites the user approved for it, and changes nothing. ${HOW} Tools that change data run through fwai_plugin_call. With no list below, no plugin offers a read-only tool now.`,
  parameters: FwaiPluginToolCallInput,
  success: FwaiPluginToolCallResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Plugin tool")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  // Claude Code defers MCP tools behind ToolSearch; the catalog must be in view to be used.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, pluginQueryOffered);

const PluginCallTool = Tool.make(PLUGIN_CALL_TOOL, {
  description: `Runs a tool of a plugin, which may change the plugin's own data or reach the websites the user approved for it, such as noting a todo. ${HOW} Read-only tools run through fwai_plugin_query. With no list below, no plugin offers such a tool now.`,
  parameters: FwaiPluginToolCallInput,
  success: FwaiPluginToolCallResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Plugin tool")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, pluginCallOffered);

export const FwaiPluginSessionToolkit = Toolkit.make(PluginQueryTool, PluginCallTool);
