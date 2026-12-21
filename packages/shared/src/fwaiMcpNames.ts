/**
 * fwai: upstream's MCP tools are `t3_*` in source and fwai's own `fwai_*`; agents see both as
 * `fwai_code_*` (unprefixed names stay) and the server as `fwai-code`. A name coming back from an
 * agent resolves against the registered tools (`mcpToolNameResolver`), never by its prefix. See
 * docs/fwai/upstream.md.
 */
export const FWAI_MCP_SERVER_NAME = "fwai-code";

/**
 * The cloud environment's tool that runs a command on the user's computer. fwai's own gate
 * (LocalExecService) asks for each call, so no provider asks for it too.
 */
export const FWAI_RUN_ON_LOCAL_TOOL = "run_on_local";

/** Upstream's server name, still found in thread histories. */
export const LEGACY_MCP_SERVER_NAME = "t3-code";

const UPSTREAM_TOOL_PREFIX = "t3_";
const FWAI_TOOL_PREFIX = "fwai_";
const AGENT_TOOL_PREFIX = "fwai_code_";

/** fwai's tools that were `t3_*` in source before they took the `fwai_` prefix. */
const FORMERLY_UPSTREAM_PREFIXED: ReadonlySet<string> = new Set([
  "fwai_agent_colleagues",
  "fwai_agent_inbox",
  "fwai_agent_prior_request_read",
  "fwai_agent_propose",
  "fwai_agent_request",
  "fwai_agent_thread_list",
  "fwai_agent_thread_read",
  "fwai_chat_attach",
  "fwai_chat_attachment",
  "fwai_chat_history",
  "fwai_chat_mention",
  "fwai_link_activity",
  "fwai_link_assign",
  "fwai_link_peers",
  "fwai_thread_shares",
]);

/**
 * Every `fwai_*` tool; add a new one here. Registration refuses an `fwai_*` tool missing here, so
 * agent text that names one is always rewritten (`agentFacingMcpText`).
 */
export const FWAI_MCP_TOOLS: ReadonlySet<string> = new Set([
  ...FORMERLY_UPSTREAM_PREFIXED,
  "fwai_client_preferences_read",
  "fwai_client_preferences_update",
  "fwai_credentials",
  "fwai_vault",
  "fwai_issue_update",
]);

const unprefixed = (tool: string): string | undefined => {
  if (tool.startsWith(AGENT_TOOL_PREFIX)) return undefined;
  if (tool.startsWith(UPSTREAM_TOOL_PREFIX)) return tool.slice(UPSTREAM_TOOL_PREFIX.length);
  if (tool.startsWith(FWAI_TOOL_PREFIX)) return tool.slice(FWAI_TOOL_PREFIX.length);
  return undefined;
};

/** The name agents see for a tool registered as `tool`. */
export const agentMcpToolName = (tool: string): string => {
  const rest = unprefixed(tool);
  return rest === undefined ? tool : AGENT_TOOL_PREFIX + rest;
};

/**
 * Every name `tool` goes by: its own, the one agents see, and the `t3_*` name an fwai tool had
 * before, which thread histories still carry.
 */
export const mcpToolNameAliases = (tool: string): ReadonlyArray<string> => {
  const names = [tool];
  const agent = agentMcpToolName(tool);
  if (agent !== tool) names.push(agent);
  if (FORMERLY_UPSTREAM_PREFIXED.has(tool)) {
    names.push(UPSTREAM_TOOL_PREFIX + tool.slice(FWAI_TOOL_PREFIX.length));
  }
  return names;
};

/**
 * Looks a tool up by any name it goes by (`mcpToolNameAliases`) among `registered`, giving the name
 * it is registered under. Two registered tools never share an agent-facing name: the MCP server
 * refuses the second at startup.
 */
export const mcpToolNameResolver = (registered: Iterable<string>) => {
  const byName = new Map<string, string>();
  const tools = [...registered];
  for (const tool of tools) byName.set(tool, tool);
  for (const tool of tools) {
    for (const alias of mcpToolNameAliases(tool)) {
      if (!byName.has(alias)) byName.set(alias, tool);
    }
  }
  return (name: string): string | undefined => byName.get(name);
};

// `t3_code_*` are prompt tags, not tools.
const UPSTREAM_TOOL_MENTION = /(?<![A-Za-z0-9])t3_(?!code_)(?=[a-z])/g;
// Only fwai's own tools: other `fwai_*` words (tags, tables) are left alone.
const FWAI_TOOL_MENTION = /(?<![A-Za-z0-9])fwai_(?!code_)[a-z][a-z0-9_]*/g;

const isFwaiToolMention = (mention: string, next: string | undefined) =>
  FWAI_MCP_TOOLS.has(mention) ||
  (next === "*" && mention.endsWith("_") && [...FWAI_MCP_TOOLS].some((t) => t.startsWith(mention)));

/** Rewrites tool and server names in text written for agents (descriptions, prompts, errors). */
export const agentFacingMcpText = (text: string): string =>
  text
    .replaceAll(`mcp__${LEGACY_MCP_SERVER_NAME}__`, `mcp__${FWAI_MCP_SERVER_NAME}__`)
    .replace(UPSTREAM_TOOL_MENTION, AGENT_TOOL_PREFIX)
    .replace(FWAI_TOOL_MENTION, (mention, offset: number, whole: string) =>
      isFwaiToolMention(mention, whole[offset + mention.length])
        ? AGENT_TOOL_PREFIX + mention.slice(FWAI_TOOL_PREFIX.length)
        : mention,
    );
