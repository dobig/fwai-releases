// fwai: a group run's tool list (the permissions design §7a.2): a deferring session is not listed
// a tool its bot holds for no way of calling it; `tool_search` still finds it, marked with what it
// needs and whether the bot may ask, without its schema. Calls are the gate's: `permission_denied`.
import { FWAI_PERMISSIONS, type FwaiPermissionId } from "@t3tools/contracts";
import { agentFacingMcpText, mcpToolNameResolver } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema, McpServer } from "effect/ai";

import * as McpInvocationContext from "../McpInvocationContext.ts";
import { isGroupChatCaller } from "./chatBotCaller.ts";
import {
  groupChatGateServices,
  groupChatRunNow,
  groupChatToolMissing,
  type GroupChatGateServices,
} from "./groupChatGate.ts";
import { TOOL_PERMISSIONS } from "./permissions/toolPermissions.ts";
import { snoozedAmong, type SnoozedAmong } from "./groupChatPermissionDenied.ts";
import { FWAI_TOOL_PERMISSIONS_TOOL } from "./toolPermissions/lookup.ts";

const resolveTool = mcpToolNameResolver(Object.keys(TOOL_PERMISSIONS));

type RunNow = Effect.Success<ReturnType<typeof groupChatRunNow>>;

/**
 * What a run lacks per tool. One request (one invocation scope) reads the bot's permissions once,
 * not once per tool; the next request reads them again, so a narrowed grant shows at once.
 */
export const runListing = (services: GroupChatGateServices) => {
  const perRequest = new WeakMap<McpInvocationContext.McpInvocationScope, RunNow>();
  const runNow = Effect.fnUntraced(function* (scope: McpInvocationContext.McpInvocationScope) {
    const cached = perRequest.get(scope);
    if (cached !== undefined) return cached;
    const value = yield* groupChatRunNow(scope, services);
    perRequest.set(scope, value);
    return value;
  });
  /** What `name` (any name it goes by) lacks for this run; undefined when it is listed as is. */
  const missingFor = Effect.fnUntraced(function* (
    scope: McpInvocationContext.McpInvocationScope | undefined,
    name: string,
  ) {
    if (scope === undefined || !isGroupChatCaller(scope)) return undefined;
    const tool = resolveTool(name);
    if (tool === undefined || tool === FWAI_TOOL_PERMISSIONS_TOOL) return undefined;
    const now = yield* runNow(scope);
    const missing = groupChatToolMissing(tool, now.held);
    return missing === undefined || missing.length === 0
      ? undefined
      : { missing, requestable: now.requestable, snoozed: snoozedAmong(missing, now.held.snoozed) };
  });
  return { missingFor };
};

/** What `name` lacks for this run, read afresh; undefined when it is listed as is. */
export const missingForRun = (
  scope: McpInvocationContext.McpInvocationScope | undefined,
  name: string,
  services: GroupChatGateServices,
) => runListing(services).missingFor(scope, name);

export const layerGroupChatListing = McpServer.visibility(
  Effect.gen(function* () {
    const listing = runListing(yield* groupChatGateServices);
    return Effect.fnUntraced(function* ({ method, target }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list" || target === undefined) return true;
      const scope = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      // Only a session that searches (deferred exposure) can find what it is not listed; any
      // other lists it, and its calls get `permission_denied` saying whether it may ask.
      if (scope?.toolExposure === undefined) return true;
      return (yield* listing.missingFor(scope, target)) === undefined;
    });
  }),
  { global: true },
);

/** A tool `tool_search` found that the run lacks, as its description then reads. */
export const marked = (
  description: string,
  missing: ReadonlyArray<FwaiPermissionId>,
  requestable: boolean,
  snoozed?: SnoozedAmong | undefined,
) =>
  `Needs ${missing.map((id) => `${id} (${FWAI_PERMISSIONS[id].description})`).join(", ")}, which you do not hold here; ${
    requestable && snoozed !== undefined
      ? `your owner declined ${snoozed.permissions.join(", ")} until ${snoozed.until.slice(0, 10)}, and you cannot ask for it before then.`
      : requestable
        ? "you may ask your owner for it with fwai_permission_request now, without calling this tool first."
        : "your owner has not granted it, and you cannot ask for it."
  } ${description}`;

/** `tool_search`'s answer with the tools the run lacks marked, and their schemas left out. */
const markSearchResult = Effect.fnUntraced(function* (
  result: unknown,
  scope: McpInvocationContext.McpInvocationScope | undefined,
  listing: ReturnType<typeof runListing>,
) {
  const shown = result as { readonly isError?: boolean; readonly structuredContent?: unknown };
  if (shown.isError === true) return result;
  const structured = shown.structuredContent as
    | {
        readonly tools?: ReadonlyArray<{
          name: string;
          description: string;
          inputSchema?: unknown;
        }>;
      }
    | undefined;
  if (structured?.tools === undefined) return result;
  const tools: Array<{ name: string; description: string; inputSchema?: unknown }> = [];
  let changed = false;
  for (const tool of structured.tools) {
    const lacks = yield* listing.missingFor(scope, tool.name);
    if (lacks === undefined) {
      tools.push(tool);
      continue;
    }
    changed = true;
    tools.push({
      name: tool.name,
      description: agentFacingMcpText(
        marked(tool.description, lacks.missing, lacks.requestable, lacks.snoozed),
      ),
    });
  }
  return changed ? searchResult({ ...structured, tools }) : result;
});

const searchResult = (content: object) =>
  new McpSchema.CallToolResult({
    isError: false,
    structuredContent: content,
    content: [{ type: "text", text: JSON.stringify(content) }],
  });

/** Wraps `tool_search`'s registration so a group run's answer is marked (`markSearchResult`). */
export const markingSearch = (services: GroupChatGateServices) => {
  const listing = runListing(services);
  return <Options extends Parameters<McpServer.McpServer["Service"]["addTool"]>[0]>(
    options: Options,
  ): Options =>
    options.tool.name !== "tool_search"
      ? options
      : {
          ...options,
          handle: Effect.fnUntraced(function* (payload) {
            const result = yield* options.handle(payload);
            const scope = Option.getOrUndefined(
              yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
            );
            return (yield* markSearchResult(result, scope, listing)) as typeof result;
          }),
        };
};
