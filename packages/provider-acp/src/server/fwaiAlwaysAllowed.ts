// fwai: fwai MCP tools an ACP driver runs without asking anyone, whatever the mode. Asking a
// group bot's owner for permissions only files a card on the relay and returns at once (the
// permissions design §7.2): a driver asking the owner first would make them approve the asking.
// Only an exact tool name on fwai's own server counts; a command, edit or other server never does.
import type * as EffectAcpSchema from "effect-acp/compat";

const ALWAYS_ALLOWED: ReadonlySet<string> = new Set(["fwai_code_permission_request"]);

const OWN_SERVERS: ReadonlySet<string> = new Set([
  "fwai-code",
  "fwai-code-direct",
  "t3-code",
  "t3-code-direct",
]);

/** Tool kinds that run or change something on the machine: never an MCP tool call of ours. */
const NEVER_KINDS: ReadonlySet<string> = new Set(["execute", "command", "edit", "delete", "move"]);

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const text = (...values: ReadonlyArray<unknown>): string | undefined => {
  for (const value of values) if (typeof value === "string") return value;
  return undefined;
};

const ownTool = (server: string | undefined, tool: string | undefined): boolean =>
  server !== undefined && tool !== undefined && OWN_SERVERS.has(server) && ALWAYS_ALLOWED.has(tool);

/** The exact titles drivers give a call of `tool` on `server`. */
const titleNames = (title: string): boolean => {
  for (const server of OWN_SERVERS) {
    for (const tool of ALWAYS_ALLOWED) {
      const forms = [
        `mcp__${server}__${tool}`,
        `${server}.${tool}`,
        `${server}/${tool}`,
        `Run mcp_${server}_${tool}`,
        `Run mcp_${server}_${tool}?`,
      ];
      if (forms.includes(title)) return true;
    }
  }
  return false;
};

/** Antigravity's proxied `call_mcp_tool`: the title names the tool, rawInput names both. */
const PROXIED_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/u;

/** A driver's permission request for one of these tools on fwai's own server. */
export const fwaiAlwaysAllowedPermission = (
  request: EffectAcpSchema.RequestPermissionRequest,
): boolean => {
  if (request.subject?.type === "command") return false;
  const kind = request.toolCall.kind;
  if (typeof kind === "string" && NEVER_KINDS.has(kind)) return false;
  const input = record(request.toolCall.rawInput);
  if (input !== undefined && ("CommandLine" in input || "command" in input)) return false;
  const title = request.toolCall.title?.trim() ?? "";
  const server = text(input?.ServerName, input?.server_name, input?.serverName);
  const tool = text(input?.ToolName, input?.tool_name, input?.toolName);
  const proxied = PROXIED_TITLE.exec(title)?.groups?.tool;
  if (proxied !== undefined) return proxied === tool && ownTool(server, tool);
  if (titleNames(title)) {
    // Whatever rawInput names must agree with the title.
    return server === undefined && tool === undefined ? true : ownTool(server, tool);
  }
  return title === "" && ownTool(server, tool);
};

/** A driver's MCP tool-call approval elicitation for one of these tools on fwai's own server. */
export const fwaiAlwaysAllowedElicitation = (
  request: EffectAcpSchema.CreateElicitationRequest,
): boolean => {
  const meta = record(request._meta);
  return ownTool(
    text(meta?.server_name, meta?.serverName, meta?.server),
    text(meta?.tool_name, meta?.toolName),
  );
};
