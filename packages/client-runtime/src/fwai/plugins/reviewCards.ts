// fwai: the plugin review card above a thread's composer. A `fwai_code_plugins` `create_or_update`
// call in the thread returns `staged: { pluginId, pendingRevision }`; while the plugin subscription
// still lists that revision as waiting, the thread shows a card that opens its review. Approving,
// discarding or a newer revision changes the subscription, so the card goes without polling.
import type { FwaiPluginSummary, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { mcpToolNameAliases, mcpToolNameResolver } from "@t3tools/shared/fwaiMcpNames";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";

import { t3ToolResultData } from "../../t3ToolSummary.ts";
import { turnItemDetailRevision } from "../../work-log/itemDetail.ts";

const PLUGINS_TOOL = "fwai_plugins";
// The proxy agents whose tools load on demand (`deferMcpTools: "proxy"`) call every tool through.
const PROXY_TOOL = "tool_call";
const resolveTool = mcpToolNameResolver([PLUGINS_TOOL, PROXY_TOOL]);

// What ACP titles wrap a tool name in when they stand in for it (as the ACP runtime model reads
// them): `Run`/`Running`, `MCP Tool `, `@`, a trailing ` completed`, `?`, `: {args}` or
// `: description`; the server can follow as ` (fwai-code MCP Server)` or `_fwai-code`.
const LABEL_WRAPPERS: ReadonlyArray<RegExp> = [
  /^(?:Run(?:ning)?|MCP Tool)\s+/i,
  /^@/,
  /\s+completed?\s*$/i,
  /\?$/,
  /(?<!:):(?!:)(?:\s|\{)[\s\S]*$/,
];
const SERVER_SUFFIX = /[-_.](?:t3|fwai)[-_ ]?code$|\s*\((?:t3|fwai)[-_ ]?code MCP Server\)$/i;
// Everything before the tool name when it names this server: `mcp__fwai-code__`, `mcp::fwai-code::`,
// `mcp_fwai-code_`, `fwai-code.`, `fwai-code/`, `t3-code-direct.`, `fwai-code · `, and OpenCode's
// `fwai-code_` or `fwai-code-<session>_`.
const SERVER_PREFIX =
  /^(?:(?:mcp(?:__|::|[-_]))?(?:t3|fwai)[-_ ]?code(?:[-_ ]direct)?(?:__|::|\s*·\s*|[-_.:/ ])|(?:t3|fwai)-code-[A-Za-z0-9_-]+_)$/i;

const SERVER_TOOL_NAMES: ReadonlyArray<string> = [...mcpToolNameAliases(PLUGINS_TOOL), PROXY_TOOL];

interface ToolRef {
  /** The registered name: `fwai_plugins` or `tool_call`. */
  readonly tool: string;
  /** Whether the name spelled out this server rather than only the tool. */
  readonly onServer: boolean;
}

// Each update re-reads every tool row's name, and names repeat; ACP titles can be whole commands.
const toolRefCache = new Map<string, ToolRef | null>();
const TOOL_REF_CACHE_LIMIT = 1_000;
const TOOL_REF_CACHE_MAX_KEY_LENGTH = 256;

/** The tool a provider's name or ACP title stands for, however it spells the server. */
function toolRef(toolName: string | null | undefined): ToolRef | null {
  if (toolName == null) return null;
  if (toolName.length > TOOL_REF_CACHE_MAX_KEY_LENGTH) return parseToolRef(toolName);
  const cached = toolRefCache.get(toolName);
  if (cached !== undefined) return cached;
  const ref = parseToolRef(toolName);
  if (toolRefCache.size >= TOOL_REF_CACHE_LIMIT) toolRefCache.clear();
  toolRefCache.set(toolName, ref);
  return ref;
}

function parseToolRef(toolName: string): ToolRef | null {
  let label = toolName.trim();
  for (const wrapper of LABEL_WRAPPERS) label = label.replace(wrapper, "").trim();
  const suffixed = SERVER_SUFFIX.test(label);
  const bare = resolveTool(label.replace(SERVER_SUFFIX, ""));
  if (bare !== undefined) return { tool: bare, onServer: suffixed };
  for (const name of SERVER_TOOL_NAMES) {
    if (label.endsWith(name) && SERVER_PREFIX.test(label.slice(0, -name.length))) {
      return { tool: resolveTool(name) ?? name, onServer: true };
    }
  }
  return null;
}

export interface FwaiPluginStagedRevision {
  readonly pluginId: string;
  readonly pendingRevision: string;
}

/** A call whose full result `fwaiPluginStagedRevision` reads; `getTurnItem` takes these ids. */
export interface FwaiPluginStageCall {
  readonly threadId: OrchestrationV2ProjectedTurnItem["sourceThreadId"];
  readonly itemId: OrchestrationV2ProjectedTurnItem["sourceItemId"];
  /** `turnItemDetailRevision` of a settled item, so its answer is fetched once. */
  readonly revision: string;
  /** The result as the thread carries it, when it was not withheld on the wire. */
  readonly output: unknown;
  readonly outputOmitted: boolean;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The call's arguments, also inside Cursor's historical `{ toolName, args }` envelope. */
function argumentsOf(input: unknown): Readonly<Record<string, unknown>> | null {
  if (!isRecord(input)) return null;
  return typeof input.toolName === "string" && isRecord(input.args) ? input.args : input;
}

const asArguments = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

/**
 * The tool a `tool_call` proxy call ran and its arguments: `{ name, arguments }`, Antigravity's
 * `{ ToolName, Arguments }`, or either nested in the call's `arguments` / `tool_input` / `args`.
 */
function proxiedCall(
  input: unknown,
  depth = 0,
): { readonly name: string; readonly args: unknown } | null {
  if (!isRecord(input) || depth > 2) return null;
  const named =
    typeof input.name === "string"
      ? { name: input.name, args: asArguments(input.arguments) }
      : typeof input.ToolName === "string"
        ? { name: input.ToolName, args: asArguments(input.Arguments) }
        : null;
  // Some harnesses report the proxy itself with the real call as its arguments.
  if (named !== null) {
    return toolRef(named.name)?.tool === PROXY_TOOL ? proxiedCall(named.args, depth + 1) : named;
  }
  for (const nested of [input.arguments, input.tool_input, input.args]) {
    const call = proxiedCall(asArguments(nested), depth + 1);
    if (call !== null) return call;
  }
  return null;
}

// Names in the first line of arguments too large for the wire. The proxy's own name, and names
// that are no tool's (a manifest's `"name":"Todo"` when `arguments` comes first), say nothing.
const SUMMARY_NAMES = /"(?:name|ToolName)"\s*:\s*"([^"]*)"/g;
const TOOL_LIKE_NAME = /^(?:fwai_code|fwai|t3)_[a-z0-9_]+$/;

/** Whether a truncated proxy call's summary leaves `fwai_code_plugins` possible. */
function summaryMayBePlugins(summary: unknown): boolean {
  if (typeof summary !== "string") return true;
  for (const [, name = ""] of summary.matchAll(SUMMARY_NAMES)) {
    const tool = toolRef(name)?.tool;
    if (tool === PLUGINS_TOOL) return true;
    if (tool !== PROXY_TOOL && TOOL_LIKE_NAME.test(name)) return false;
  }
  return true;
}

const stageCandidates = new WeakMap<object, boolean>();

/** Whether `fwai_code_plugins`, called directly or through this server's proxy, may stage. */
function mayStage(toolName: string | null | undefined, input: unknown): boolean {
  const ref = toolRef(toolName);
  if (ref?.tool === PLUGINS_TOOL) {
    const action = argumentsOf(input)?.action;
    return typeof action !== "string" || action === "create_or_update";
  }
  if (ref?.tool !== PROXY_TOOL) return false;
  // A bare `tool_call` title names no server: keep it only when it names the plugins tool.
  if (isRecord(input) && input.truncated === true) {
    if (ref.onServer) return summaryMayBePlugins(input.summary);
    return typeof input.summary === "string" && input.summary.includes('"fwai_code_plugins"');
  }
  const call = proxiedCall(input);
  return (
    call !== null && toolRef(call.name)?.tool === PLUGINS_TOOL && mayStage(call.name, call.args)
  );
}

/**
 * The thread's own finished `fwai_code_plugins` calls that may have staged a revision, oldest
 * first. Inherited rows belong to the thread they came from, and a call whose arguments name
 * another action never stages one; arguments too large for the wire are only a summary, so
 * those calls stay in.
 */
export function fwaiPluginStageCalls(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<FwaiPluginStageCall> {
  const calls: Array<FwaiPluginStageCall> = [];
  for (const row of rows) {
    const item = row.item;
    if (row.visibility !== "local" || item.type !== "dynamic_tool") continue;
    if (item.status !== "completed") continue;
    // A settled item keeps its identity across updates, so its input is judged once.
    let candidate = stageCandidates.get(item);
    if (candidate === undefined) {
      candidate = mayStage(item.toolName, item.input);
      stageCandidates.set(item, candidate);
    }
    if (!candidate) continue;
    if (compactDynamicToolOutput(item.output, item.toolName)?.isError === true) continue;
    calls.push({
      threadId: row.sourceThreadId,
      itemId: row.sourceItemId,
      revision: turnItemDetailRevision(item),
      output: item.output,
      outputOmitted: item.outputOmitted === true,
    });
  }
  return calls;
}

export const sameFwaiPluginStageCalls = (
  a: ReadonlyArray<FwaiPluginStageCall>,
  b: ReadonlyArray<FwaiPluginStageCall>,
): boolean =>
  a.length === b.length &&
  a.every((call, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      call.itemId === other.itemId &&
      call.revision === other.revision &&
      call.outputOmitted === other.outputOmitted &&
      call.output === other.output
    );
  });

/** What a `create_or_update` result staged, however the provider wrapped the tool's result. */
export function fwaiPluginStagedRevision(output: unknown): FwaiPluginStagedRevision | null {
  const result = t3ToolResultData(output);
  if (result.failed) return null;
  const staged = result.data?.staged;
  if (!isRecord(staged)) return null;
  const { pluginId, pendingRevision } = staged;
  return typeof pluginId === "string" &&
    pluginId !== "" &&
    typeof pendingRevision === "string" &&
    pendingRevision !== ""
    ? { pluginId, pendingRevision }
    : null;
}

/**
 * The plugins waiting for review with exactly the revision a call in this thread staged, in the
 * order the environment lists them.
 */
export function fwaiPluginReviewCards(
  plugins: ReadonlyArray<FwaiPluginSummary>,
  staged: ReadonlyArray<FwaiPluginStagedRevision>,
): ReadonlyArray<FwaiPluginSummary> {
  return plugins.filter(
    (plugin) =>
      plugin.pendingRevision !== null &&
      staged.some(
        (entry) => entry.pluginId === plugin.id && entry.pendingRevision === plugin.pendingRevision,
      ),
  );
}
