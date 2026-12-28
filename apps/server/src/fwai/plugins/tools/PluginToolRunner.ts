// fwai: runs one tool of an installed plugin from its hash-checked active revision. Every host call
// re-checks, in the same step as the act, that the switch is on and the plugin still enabled,
// intact and at the call's revision; switching off, disabling, updating or removing the plugin
// ends its running calls.
import {
  FWAI_PLUGIN_MAX_KV_KEY_BYTES,
  type FwaiPluginError,
  type FwaiPluginTool,
  fwaiSafeJsonSchemaMatches,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  FwaiPluginService,
  type FwaiPluginToolCatalog,
  type FwaiPluginToolsModule,
} from "../FwaiPluginService.ts";
import { pluginError } from "../pluginStore.ts";
import { PluginToolWorkers, type ToolHost } from "./PluginToolWorkers.ts";
import { toolFetch } from "./toolFetch.ts";
import type { ToolHostRequest } from "./toolProtocol.ts";

const TOOL_MAX_ARGUMENTS_BYTES = 64 * 1024;

/** A call that ran and did not succeed: the plugin's own error text, or a limit it broke. */
export class PluginToolFailure extends Schema.TaggedError<PluginToolFailure>()(
  "PluginToolFailure",
  {
    reason: Schema.Literals(["invalid_arguments", "failed", "stopped"]),
    /** With `failed`, text the plugin may have written, at most 4 KiB. */
    message: Schema.String,
  },
) {}

export interface PluginToolResult {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly revision: string;
  readonly tool: FwaiPluginTool;
  /** What the tool returned: a string or JSON. */
  readonly result: unknown;
}

export interface RunToolInput {
  readonly pluginId: string;
  readonly tool: string;
  readonly arguments?: unknown;
}

export class PluginToolRunner extends Context.Service<
  PluginToolRunner,
  {
    readonly runTool: (
      input: RunToolInput,
    ) => Effect.Effect<PluginToolResult, FwaiPluginError | PluginToolFailure>;
  }
>()("t3/fwai/plugins/tools/PluginToolRunner") {}

const encodeJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface RunningCall {
  readonly revision: string;
  readonly stop: Deferred.Deferred<void>;
}

export interface RunnerOptions {
  /** For tests; production fetches public addresses only, through `toolFetch`. */
  readonly fetch?: typeof toolFetch;
}

export const make = Effect.fn("PluginToolRunner.make")(function* (options: RunnerOptions = {}) {
  const plugins = yield* FwaiPluginService;
  const workers = yield* PluginToolWorkers;
  const fetch = options.fetch ?? toolFetch;
  const running = new Map<string, Set<RunningCall>>();

  const usable = (catalog: FwaiPluginToolCatalog, pluginId: string, revision: string) =>
    catalog.entries.some((entry) => entry.pluginId === pluginId && entry.revision === revision);

  /** Ends every call whose plugin no longer serves the revision the call began with. */
  const stopStale = (catalog: FwaiPluginToolCatalog) =>
    Effect.forEach(
      [...running.entries()].flatMap(([pluginId, calls]) =>
        [...calls].filter((call) => !usable(catalog, pluginId, call.revision)),
      ),
      (call) => Deferred.succeed(call.stop, undefined),
      { discard: true },
    );
  yield* plugins.toolCatalogChanges.pipe(Stream.runForEach(stopStale), Effect.forkScoped);

  const hostFor = (module: FwaiPluginToolsModule, tool: FwaiPluginTool): ToolHost => {
    const pluginId = module.summary.id;
    const readOnly = tool.readOnly === true;
    const current = plugins.requireToolRevision(pluginId, module.revision);
    const kv = Effect.andThen(current, (summary) =>
      summary.approvedPermissions.includes("storage:kv")
        ? Effect.void
        : Effect.fail(pluginError("permission_denied", "This plugin was not granted storage:kv.")),
    );
    const writable = readOnly
      ? Effect.fail(pluginError("permission_denied", "A read-only tool cannot change stored data."))
      : kv;
    const checkKey = (key: string) =>
      key.length === 0 || Buffer.byteLength(key, "utf8") > FWAI_PLUGIN_MAX_KV_KEY_BYTES
        ? Effect.fail(
            pluginError("kv_quota", `Keys are 1 to ${FWAI_PLUGIN_MAX_KV_KEY_BYTES} bytes.`),
          )
        : Effect.void;
    const handle = (request: ToolHostRequest): Effect.Effect<unknown, FwaiPluginError> => {
      switch (request._tag) {
        case "storage.get":
          return checkKey(request.key).pipe(
            Effect.andThen(kv),
            Effect.andThen(plugins.kvGet(pluginId, request.key)),
          );
        case "storage.list":
          return kv.pipe(
            Effect.andThen(plugins.kvList(pluginId)),
            Effect.map((entries) => ({
              entries:
                request.prefix === undefined
                  ? entries
                  : entries.filter((entry) => entry.key.startsWith(request.prefix!)),
            })),
          );
        case "storage.set":
          return checkKey(request.key).pipe(
            Effect.andThen(writable),
            Effect.andThen(
              plugins.kvSet({
                pluginId,
                key: request.key,
                value: request.value,
                expectedRevision: request.expectedRevision,
                by: "agent",
                activeRevision: module.revision,
              }),
            ),
          );
        case "storage.delete":
          return checkKey(request.key).pipe(
            Effect.andThen(writable),
            Effect.andThen(
              plugins.kvDelete({
                pluginId,
                key: request.key,
                expectedRevision: request.expectedRevision,
                by: "agent",
                activeRevision: module.revision,
              }),
            ),
          );
        case "fetch": {
          const domains = module.manifest.toolDomains;
          if (domains === undefined) {
            return Effect.fail(
              pluginError("permission_denied", "This plugin was approved for no domains."),
            );
          }
          const method = (request.method ?? "GET").toUpperCase();
          if (readOnly && method !== "GET" && method !== "HEAD") {
            return Effect.fail(
              pluginError("permission_denied", "A read-only tool fetches only with GET and HEAD."),
            );
          }
          return current.pipe(Effect.andThen(fetch(request, { domains, readOnly })));
        }
      }
    };
    return {
      handle,
      log: (text) => Effect.logDebug("plugin tool log", { pluginId, tool: tool.name, text }),
    };
  };

  const runTool: PluginToolRunner["Service"]["runTool"] = Effect.fn("PluginToolRunner.runTool")(
    function* (input) {
      const module = yield* plugins.readToolsModule(input.pluginId);
      const tool = module.manifest.tools?.find((candidate) => candidate.name === input.tool);
      if (tool === undefined) {
        return yield* pluginError("not_found", `This plugin has no tool "${input.tool}".`);
      }
      const args = input.arguments ?? {};
      const argumentsJson = encodeJson(args);
      if (Option.isNone(argumentsJson) || argumentsJson.value === undefined) {
        return yield* new PluginToolFailure({
          reason: "invalid_arguments",
          message: "The arguments are not JSON.",
        });
      }
      if (Buffer.byteLength(argumentsJson.value, "utf8") > TOOL_MAX_ARGUMENTS_BYTES) {
        return yield* new PluginToolFailure({
          reason: "invalid_arguments",
          message: `A tool's arguments are at most ${TOOL_MAX_ARGUMENTS_BYTES} bytes.`,
        });
      }
      if (!fwaiSafeJsonSchemaMatches(tool.inputSchema, args)) {
        return yield* new PluginToolFailure({
          reason: "invalid_arguments",
          message: "The arguments do not match the tool's inputSchema.",
        });
      }
      const stop = yield* Deferred.make<void>();
      const call: RunningCall = { revision: module.revision, stop };
      const register = Effect.sync(() => {
        const calls = running.get(module.summary.id) ?? new Set<RunningCall>();
        calls.add(call);
        running.set(module.summary.id, calls);
      });
      const unregister = Effect.sync(() => {
        const calls = running.get(module.summary.id);
        calls?.delete(call);
        if (calls?.size === 0) running.delete(module.summary.id);
      });
      const stopped = new PluginToolFailure({
        reason: "stopped",
        message: "The plugin was turned off, changed or removed during the call.",
      });
      const outcome = yield* Effect.acquireUseRelease(
        register,
        () =>
          Effect.gen(function* () {
            // A change between reading the files and registering ends the call here.
            if (!usable(yield* plugins.toolCatalog, module.summary.id, module.revision)) {
              return yield* stopped;
            }
            return yield* Effect.raceFirst(
              workers.run(module.summary.id, {
                source: module.source,
                tool: tool.name,
                argumentsJson: argumentsJson.value!,
                host: hostFor(module, tool),
              }),
              Deferred.await(stop).pipe(Effect.andThen(Effect.fail(stopped))),
            );
          }),
        () => unregister,
      );
      if (outcome._tag === "failed") {
        return yield* new PluginToolFailure({ reason: "failed", message: outcome.message });
      }
      return {
        pluginId: module.summary.id,
        pluginName: module.manifest.name,
        revision: module.revision,
        tool,
        result: outcome.result,
      } satisfies PluginToolResult;
    },
  );

  return PluginToolRunner.of({ runTool });
});

export const layer = Layer.effect(PluginToolRunner, make());
