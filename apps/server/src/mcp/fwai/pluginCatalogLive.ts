// fwai: keeps the plugin tools' descriptions equal to the live catalog. Registering the toolkit
// again would build a second McpServer, so toolRegistration.ts keeps both final `addTool` options
// and their server, and one scoped fiber replaces the same-named tool in place when its text
// changed: calls in flight finish, nothing is rebuilt, and `tools/list_changed` is announced.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { McpSchema, type McpServer } from "effect/ai";

import * as FwaiPluginService from "../../fwai/plugins/FwaiPluginService.ts";
import { raisePluginToolsRevision } from "../../fwai/plugins/tools/pluginToolsRevision.ts";
import { kindOfTool, liveDescription, PLUGIN_TOOLS } from "./plugins/pluginCatalog.ts";

type Server = McpServer.McpServer["Service"];
type AddToolOptions = Parameters<Server["addTool"]>[0];

export interface KeptPluginTools {
  server: Server | undefined;
  readonly options: Map<string, AddToolOptions>;
}

export const makeKept = (): KeptPluginTools => ({ server: undefined, options: new Map() });

/** Keeps a plugin tool's final options, by the name it was registered under. */
export const keep = (
  kept: KeptPluginTools,
  server: Server,
  sourceName: string,
  options: AddToolOptions,
) => {
  if (!PLUGIN_TOOLS.has(sourceName)) return;
  kept.server = server;
  kept.options.set(sourceName, options);
};

/** Follows the plugin service's catalog for the tools `kept` holds, for the registration's life. */
export const follow = Effect.fn("FwaiPluginCatalogLive.follow")(function* (kept: KeptPluginTools) {
  const server = kept.server;
  if (server === undefined || kept.options.size === 0) return;
  const plugins = yield* Effect.serviceOption(FwaiPluginService.FwaiPluginService);
  if (Option.isNone(plugins)) return;
  const registered = new Map(
    [...kept.options].map(([name, options]) => [name, options.tool.description ?? ""]),
  );
  const served = new Map(registered);
  let offered = { query: false, call: false };
  const lock = yield* Semaphore.make(1);
  // Always the catalog as it is now, so an event and the first read can come in either order.
  const apply = lock.withPermits(1)(
    Effect.gen(function* () {
      const catalog = yield* plugins.value.toolCatalog;
      let changed = false;
      for (const [name, options] of kept.options) {
        const kind = kindOfTool(name);
        if (kind === undefined) continue;
        const description = liveDescription(registered.get(name) ?? "", catalog, kind);
        if (description === served.get(name)) continue;
        served.set(name, description);
        changed = true;
        yield* server.addTool({
          ...options,
          tool: new McpSchema.Tool({ ...options.tool, description }),
        });
      }
      const now = { query: catalog.counts.query > 0, call: catalog.counts.call > 0 };
      if (changed || now.query !== offered.query || now.call !== offered.call) {
        offered = now;
        raisePluginToolsRevision();
      }
    }),
  );
  yield* plugins.value.toolCatalogChanges.pipe(
    Stream.runForEach(() => apply),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* apply;
});
