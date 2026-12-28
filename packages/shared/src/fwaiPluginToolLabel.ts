// fwai: the timeline title of a call to `fwai_plugin_query` or `fwai_plugin_call`: the
// plugin's name and its tool's title from the result, else `<plugin id>: <tool>` from the
// arguments. Never the tool's title alone, so a plugin cannot pass itself off as another tool.
import * as Predicate from "effect/Predicate";

import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";

const FWAI_PLUGIN_TOOL_LABEL_MAX = 140;

const PLUGIN_TOOLS: ReadonlySet<string> = new Set(["fwai_plugin_query", "fwai_plugin_call"]);

/** Whether `toolName`, however a provider spells it, is one of the two plugin tools. */
const isFwaiPluginTool = (toolName: string | null | undefined): boolean => {
  const id = resolveT3McpToolId(toolName);
  return id !== null && PLUGIN_TOOLS.has(id);
};

const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ");

const bounded = (text: string) => {
  const characters = Array.from(oneLine(text).trim());
  return characters.length <= FWAI_PLUGIN_TOOL_LABEL_MAX
    ? characters.join("")
    : `${characters.slice(0, FWAI_PLUGIN_TOOL_LABEL_MAX - 1).join("")}…`;
};

/** `<plugin name>: <tool title or name>`, as the server puts it in the result. */
export const fwaiPluginToolLabel = (pluginName: string, tool: { name: string; title?: string }) =>
  bounded(`${pluginName}: ${tool.title ?? tool.name}`);

/** The label a plugin tool's result carries, kept when its output is compacted. */
export const fwaiPluginToolOutput = (
  data: Readonly<Record<PropertyKey, unknown>>,
  toolName: string | null | undefined,
): { pluginToolLabel?: string } => {
  const label = data.pluginToolLabel;
  if (!isFwaiPluginTool(toolName) || typeof label !== "string") return {};
  const text = bounded(label);
  return text.length === 0 ? {} : { pluginToolLabel: text };
};

/** The title a timeline shows for a plugin tool's call, or undefined for any other tool. */
export const fwaiPluginToolTitle = (
  toolName: string | null | undefined,
  input: unknown,
  output: unknown,
): string | undefined => {
  if (!isFwaiPluginTool(toolName)) return undefined;
  const label = Predicate.isObject(output) ? output.pluginToolLabel : undefined;
  if (typeof label === "string" && label.trim() !== "") return bounded(label);
  const args = Predicate.isObject(input) ? input : undefined;
  const plugin = typeof args?.plugin === "string" ? args.plugin : "";
  const tool = typeof args?.tool === "string" ? args.tool : "";
  return plugin === "" || tool === "" ? undefined : bounded(`${plugin}: ${tool}`);
};
