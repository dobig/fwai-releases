// fwai: the Pi bridge's part for plugins' tools, spliced into mcpExtensionSource.ts as plain
// source (no T3 imports inside). The plugin tools run unasked only when our own bridge registered
// that name, as `isReadOnlyMcpTool` checks; `fwaiRelisted` says which active tools to drop or add
// once the list read before a turn differs from the last one.
export const FWAI_PI_PLUGIN_TOOLS_SOURCE = `
const FWAI_PLUGIN_TOOL_NAMES = ["fwai_code_plugin_query", "fwai_code_plugin_call"];

function fwaiOwnPluginTool(pi: ExtensionAPI, extensionPath: string | undefined, name: string): boolean {
  if (extensionPath === undefined || typeof pi.getAllTools !== "function") return false;
  const named = FWAI_PLUGIN_TOOL_NAMES.some((tool) =>
    name === "mcp__t3-code__" + tool || name === "mcp__t3_code__" + tool);
  return named && pi.getAllTools().some((tool) => tool.name === name &&
    typeof tool.sourceInfo?.path === "string" &&
    NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath));
}

function fwaiRelisted(
  previous: ReadonlyArray<McpTool>,
  next: ReadonlyArray<McpTool>,
  publicPrefix: string,
  aliasPrefix: string,
  directTools: ReadonlySet<string>,
): { readonly active: (current: ReadonlyArray<string>) => Array<string> } | undefined {
  const key = (tools: ReadonlyArray<McpTool>) =>
    JSON.stringify(tools.map((tool) => [tool.name, tool.description ?? "", tool.inputSchema ?? null]));
  if (key(previous) === key(next)) return undefined;
  const names = new Set(next.map((tool) => tool.name));
  const gone = new Set(previous.filter((tool) => !names.has(tool.name))
    .flatMap((tool) => [publicPrefix + tool.name, aliasPrefix + tool.name]));
  const known = new Set(previous.map((tool) => tool.name));
  const added = next.filter((tool) => !known.has(tool.name) && directTools.has(tool.name))
    .map((tool) => publicPrefix + tool.name);
  return {
    active: (current) => [
      ...current.filter((name) => !gone.has(name)),
      ...added.filter((name) => !current.includes(name)),
    ],
  };
}
`;
