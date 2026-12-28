// fwai: runs a plugin's tool for `fwai_plugin_query` and `fwai_plugin_call`. Everything
// the plugin wrote, its result and its errors alike, comes back inside a per-call fence.
import {
  type FwaiPluginError,
  type FwaiPluginToolCallInput,
  fwaiSafeJsonSchemaMatches,
} from "@t3tools/contracts";
import { fwaiPluginToolLabel } from "@t3tools/shared/fwaiPluginToolLabel";
import * as Effect from "effect/Effect";

import * as FwaiPluginService from "../../../fwai/plugins/FwaiPluginService.ts";
import * as PluginToolRunner from "../../../fwai/plugins/tools/PluginToolRunner.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { isGroupChatCaller } from "../callerRun.ts";
import { environmentAccess } from "../environmentAccess.ts";
import { failed, invalid } from "../secretInput.ts";
import { pluginFailure } from "./handlers.ts";
import { catalogSection, type PluginToolKind, pluginToolKind } from "./pluginCatalog.ts";
import { makePluginFence, type PluginFence } from "./pluginFence.ts";
import { FwaiPluginSessionToolkit } from "./sessionTools.ts";

const FAILED_TEXT_MAX_BYTES = 4 * 1024;

const OWNER_ONLY =
  "Plugin tools run only in the owner's own threads in this version, not for another account, a group chat or a colleague's request.";

const cut = (text: string, maxBytes: number) => {
  const bytes = Buffer.from(text, "utf8");
  return bytes.byteLength <= maxBytes
    ? text
    : `${bytes
        .subarray(0, maxBytes)
        .toString("utf8")
        .replace(/\uFFFD$/u, "")}…`;
};

/** The whole current catalog, fenced, for a call that named no usable tool. */
const currentCatalog = (fence: PluginFence, catalog: FwaiPluginService.FwaiPluginToolCatalog) => {
  const query = catalogSection(catalog, "query");
  const call = catalogSection(catalog, "call");
  if (query === undefined && call === undefined) return "No plugin offers a tool now.";
  return [
    fence.notice,
    ...(query === undefined ? [] : [`fwai_plugin_query:\n${fence.wrap(query)}`]),
    ...(call === undefined ? [] : [`fwai_plugin_call:\n${fence.wrap(call)}`]),
  ].join("\n");
};

const runFailure = (
  fence: PluginFence,
  error: FwaiPluginError | PluginToolRunner.PluginToolFailure,
) => {
  if (error._tag !== "PluginToolFailure") return pluginFailure(error);
  switch (error.reason) {
    case "failed":
      return failed(
        `The tool failed. ${fence.notice}\n${fence.wrap(cut(error.message, FAILED_TEXT_MAX_BYTES))}`,
      );
    case "invalid_arguments":
      return invalid(error.message);
    case "stopped":
      return failed(error.message);
  }
};

const resultText = (result: unknown) =>
  typeof result === "string" ? result : (JSON.stringify(result) ?? "null");

const run = (kind: PluginToolKind) =>
  Effect.fn(`FwaiPluginSessionTools.${kind}`)(function* (input: FwaiPluginToolCallInput) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    yield* McpInvocationContext.requireThreadScope(scope, "A plugin's tool");
    yield* environmentAccess;
    // `reads` has no link fence of its own, and a read tool here can reach stored data and the web.
    yield* assertNotLinked(yield* readCaller(), "use plugins installed on this environment");
    if (scope.fwaiRun?.actingAccountId !== undefined || isGroupChatCaller(scope)) {
      return yield* failed(OWNER_ONLY);
    }
    const plugins = yield* FwaiPluginService.FwaiPluginService;
    yield* plugins.requireEnabled.pipe(Effect.mapError(pluginFailure));
    const fence = yield* makePluginFence;
    const catalog = yield* plugins.toolCatalog;
    const entry = catalog.entries.find(
      (candidate) => candidate.pluginId === input.plugin && candidate.tool.name === input.tool,
    );
    if (entry === undefined) {
      return yield* invalid(
        `No usable tool is named ${input.plugin}.${input.tool}. ${currentCatalog(fence, catalog)}`,
      );
    }
    if (kind === "query" && pluginToolKind(entry.tool) !== "query") {
      return yield* invalid(
        `${input.plugin}.${input.tool} can change data, so it runs through fwai_plugin_call.`,
      );
    }
    const args = input.arguments ?? {};
    if (!fwaiSafeJsonSchemaMatches(entry.tool.inputSchema, args)) {
      return yield* invalid(
        `The arguments do not match the tool's inputSchema. ${fence.notice}\n${fence.wrapJson(entry.tool.inputSchema)}`,
      );
    }
    const runner = yield* PluginToolRunner.PluginToolRunner;
    const outcome = yield* runner
      .runTool({ pluginId: entry.pluginId, tool: entry.tool.name, arguments: args })
      .pipe(Effect.mapError((error) => runFailure(fence, error)));
    return {
      notice: fence.notice,
      pluginToolLabel: fwaiPluginToolLabel(outcome.pluginName, outcome.tool),
      result: fence.wrap(resultText(outcome.result)),
    };
  });

export const layer = McpToolAccess.toLayer(FwaiPluginSessionToolkit, {
  fwai_plugin_query: McpToolAccess.reads(run("query")),
  fwai_plugin_call: McpToolAccess.writes(run("call"), {
    linkedCallers: { refused: "use plugins installed on this environment" },
  }),
});
