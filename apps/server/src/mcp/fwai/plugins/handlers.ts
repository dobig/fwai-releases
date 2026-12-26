import {
  type FwaiPluginError,
  type FwaiPluginKvEntry,
  type FwaiPluginManifest,
  type FwaiPluginSummary,
  type FwaiPluginsToolInput,
  type FwaiPluginsToolKvEntry,
  type FwaiPluginsToolManifest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as FwaiPluginService from "../../../fwai/plugins/FwaiPluginService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { environmentAccess } from "../environmentAccess.ts";
import { failed, invalid } from "../secretInput.ts";
import { FWAI_PLUGIN_GUIDE } from "./pluginGuide.ts";
import { makePluginFence, type PluginFence } from "./pluginFence.ts";
import { FwaiPluginsToolkit } from "./tools.ts";

type Input = FwaiPluginsToolInput;

const READ_ACTIONS: ReadonlySet<Input["action"]> = new Set([
  "guide",
  "list",
  "get",
  "kv_list",
  "kv_get",
]);
const KV_WRITE_ACTIONS: ReadonlySet<Input["action"]> = new Set(["kv_set", "kv_delete"]);

const AGENT_GUIDE_SUMMARY_CHARS = 200;

export const pluginFailure = (error: FwaiPluginError) =>
  error.code === "unsupported" ? failed(error.message) : invalid(error.message);

const requireField = <A>(value: A | undefined, action: string, field: string) =>
  value === undefined
    ? Effect.fail(invalid(`\`${action}\` needs \`${field}\`.`))
    : Effect.succeed(value);

/** A manifest's tools as agents read them: only those sessions can call now, with full schemas. */
const toolsView = (fence: PluginFence, manifest: FwaiPluginManifest) =>
  manifest.tools === undefined
    ? {}
    : {
        tools: fence.wrapJson({
          tools: manifest.tools,
          ...(manifest.toolDomains === undefined ? {} : { toolDomains: manifest.toolDomains }),
        }),
      };

/** Usable: the plugin is on, intact and serves this manifest. */
const servesTools = (plugin: FwaiPluginSummary) =>
  plugin.enabled && plugin.activeRevision !== null && plugin.integrityError === null;

const manifestView = (
  fence: PluginFence,
  manifest: FwaiPluginManifest | null,
  tools: "usable" | "count" | "none" = "none",
): FwaiPluginsToolManifest | null =>
  manifest === null
    ? null
    : {
        name: fence.wrap(manifest.name),
        version: fence.wrap(manifest.version),
        description: manifest.description === undefined ? null : fence.wrap(manifest.description),
        icon: manifest.icon ?? null,
        permissions: manifest.permissions,
        csp: manifest.csp === undefined ? null : fence.wrapJson(manifest.csp),
        agentGuide: manifest.agentGuide === undefined ? null : fence.wrap(manifest.agentGuide),
        kvSchema: manifest.kvSchema === undefined ? null : fence.wrapJson(manifest.kvSchema),
        ...(tools === "usable" ? toolsView(fence, manifest) : {}),
        ...(tools === "count" && manifest.tools !== undefined
          ? { toolCount: manifest.tools.length }
          : {}),
      };

const pluginView = (fence: PluginFence, plugin: FwaiPluginSummary) => ({
  id: plugin.id,
  sourceKind: plugin.sourceKind,
  enabled: plugin.enabled,
  activeRevision: plugin.activeRevision,
  approvedPermissions: plugin.approvedPermissions,
  integrityError: plugin.integrityError,
  manifest: manifestView(fence, plugin.manifest, servesTools(plugin) ? "usable" : "none"),
  pendingRevision: plugin.pendingRevision,
  pendingManifest: manifestView(fence, plugin.pendingManifest, "count"),
});

const listEntry = (fence: PluginFence, plugin: FwaiPluginSummary) => {
  // An agent's first revision has no active manifest until the owner approves it.
  const manifest = plugin.manifest ?? plugin.pendingManifest;
  const guide = manifest?.agentGuide;
  return {
    id: plugin.id,
    name: fence.wrap(manifest?.name ?? plugin.id),
    version: fence.wrap(manifest?.version ?? ""),
    enabled: plugin.enabled,
    sourceKind: plugin.sourceKind,
    hasPendingRevision: plugin.pendingRevision !== null,
    kvStorage: plugin.approvedPermissions.includes("storage:kv"),
    agentGuideSummary:
      guide === undefined
        ? null
        : fence.wrap(
            guide.length > AGENT_GUIDE_SUMMARY_CHARS
              ? `${guide.slice(0, AGENT_GUIDE_SUMMARY_CHARS)}…`
              : guide,
          ),
    kvKeys: Object.keys(manifest?.kvSchema ?? {}).map(fence.wrap),
    ...(servesTools(plugin) && plugin.manifest !== null ? toolsView(fence, plugin.manifest) : {}),
    ...(plugin.pendingManifest?.tools === undefined
      ? {}
      : { pendingToolCount: plugin.pendingManifest.tools.length }),
  };
};

const kvEntryView = (fence: PluginFence, entry: FwaiPluginKvEntry): FwaiPluginsToolKvEntry => ({
  key: fence.wrap(entry.key),
  value: fence.wrapJson(entry.value),
  revision: entry.revision,
  updatedAt: entry.updatedAt,
  updatedBy: entry.updatedBy,
  schemaValid: entry.schemaValid,
});

/** The plugin, when it is on and was granted its KV store. */
const usableKv = (pluginId: string) =>
  Effect.flatMap(FwaiPluginService.FwaiPluginService, (plugins) =>
    plugins.requireUsable(pluginId, "storage:kv").pipe(Effect.mapError(pluginFailure)),
  );

const read = Effect.fn("FwaiPluginsTool.read")(function* (input: Input) {
  yield* environmentAccess;
  const plugins = yield* FwaiPluginService.FwaiPluginService;
  if (input.action === "guide") {
    yield* plugins.requireEnabled.pipe(Effect.mapError(pluginFailure));
    return { guide: FWAI_PLUGIN_GUIDE };
  }
  const fence = yield* makePluginFence;
  switch (input.action) {
    case "list": {
      const listed = yield* plugins.agentList.pipe(Effect.mapError(pluginFailure));
      return { notice: fence.notice, plugins: listed.map((plugin) => listEntry(fence, plugin)) };
    }
    case "get": {
      const pluginId = yield* requireField(input.pluginId, "get", "pluginId");
      const listed = yield* plugins.agentList.pipe(Effect.mapError(pluginFailure));
      const plugin = listed.find((candidate) => candidate.id === pluginId);
      if (plugin === undefined) return yield* invalid(`No plugin "${pluginId}" is installed.`);
      return { notice: fence.notice, plugin: pluginView(fence, plugin) };
    }
    case "kv_list": {
      const pluginId = yield* requireField(input.pluginId, "kv_list", "pluginId");
      yield* usableKv(pluginId);
      const entries = yield* plugins.kvList(pluginId).pipe(Effect.mapError(pluginFailure));
      const prefix = input.prefix;
      return {
        notice: fence.notice,
        entries: entries
          .filter((entry) => prefix === undefined || entry.key.startsWith(prefix))
          .map((entry) => kvEntryView(fence, entry)),
      };
    }
    default: {
      const pluginId = yield* requireField(input.pluginId, "kv_get", "pluginId");
      const key = yield* requireField(input.key, "kv_get", "key");
      yield* usableKv(pluginId);
      const entry = yield* plugins.kvGet(pluginId, key).pipe(Effect.mapError(pluginFailure));
      return entry === null
        ? { exists: false as const, revision: 0 as const }
        : { notice: fence.notice, exists: true as const, entry: kvEntryView(fence, entry) };
    }
  }
});

/** A lost compare-and-set tells the agent the key's revision now, to read it again. */
const kvWriteFailure =
  (pluginId: string, key: string, expectedRevision: number) => (error: FwaiPluginError) =>
    error.code !== "kv_conflict"
      ? Effect.fail(pluginFailure(error))
      : Effect.flatMap(FwaiPluginService.FwaiPluginService, (plugins) =>
          plugins.kvGet(pluginId, key).pipe(
            Effect.mapError(pluginFailure),
            Effect.flatMap((entry) =>
              Effect.fail(
                invalid(
                  `Conflict: the key changed since you read it (currentRevision: ${entry?.revision ?? 0}, expectedRevision: ${expectedRevision}). Nothing was written. Read it again with kv_get and decide from its current value.`,
                ),
              ),
            ),
          ),
        );

const writeKv = Effect.fn("FwaiPluginsTool.writeKv")(function* (input: Input) {
  yield* environmentAccess;
  const plugins = yield* FwaiPluginService.FwaiPluginService;
  const pluginId = yield* requireField(input.pluginId, input.action, "pluginId");
  const key = yield* requireField(input.key, input.action, "key");
  const expectedRevision = yield* requireField(
    input.expectedRevision,
    input.action,
    "expectedRevision (0 for a new key, else the revision you just read)",
  );
  yield* usableKv(pluginId);
  if (input.action === "kv_set") {
    if (input.value === undefined) {
      return yield* invalid("`kv_set` needs `value`.");
    }
    const written = yield* plugins
      .kvSet({ pluginId, key, value: input.value, expectedRevision, by: "agent" })
      .pipe(Effect.catch(kvWriteFailure(pluginId, key, expectedRevision)));
    return { revision: written.revision, deleted: false };
  }
  const deleted = yield* plugins
    .kvDelete({ pluginId, key, expectedRevision, by: "agent" })
    .pipe(Effect.catch(kvWriteFailure(pluginId, key, expectedRevision)));
  return { revision: deleted.revision, deleted: true };
});

const TOOLS_AFTER_APPROVAL =
  " Its tools become usable in your sessions from the user's next message after they approve it.";

export const stagedMessage = (activeRevision: string | null, withTools = false) =>
  `${
    activeRevision === null
      ? "Staged for the user's approval in Settings → Plugins; the plugin is not installed until they approve it. Tell the user it is waiting for them."
      : "Staged for the user's approval in Settings → Plugins; the version in use keeps running until they approve it. Tell the user it is waiting for them."
  }${withTools ? TOOLS_AFTER_APPROVAL : ""}`;

const encoder = new TextEncoder();
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const manage = Effect.fn("FwaiPluginsTool.manage")(function* (input: Input) {
  yield* environmentAccess;
  const plugins = yield* FwaiPluginService.FwaiPluginService;
  switch (input.action) {
    case "create_or_update": {
      const manifest = yield* requireField(input.manifest, "create_or_update", "manifest");
      const indexHtml = yield* requireField(input.indexHtml, "create_or_update", "indexHtml");
      const manifestJson = yield* encodeManifest(manifest).pipe(
        Effect.mapError(() => invalid("`manifest` must be a JSON object.")),
      );
      const staged = yield* plugins
        .stageAgentRevision({
          manifestJson,
          html: encoder.encode(indexHtml),
          ...(input.toolsJs === undefined ? {} : { tools: encoder.encode(input.toolsJs) }),
        })
        .pipe(Effect.mapError(pluginFailure));
      return {
        staged: {
          pluginId: staged.id,
          pendingRevision: staged.pendingRevision ?? "",
          activeRevision: staged.activeRevision,
        },
        message: stagedMessage(staged.activeRevision, staged.pendingManifest?.tools !== undefined),
      };
    }
    case "set_enabled": {
      const pluginId = yield* requireField(input.pluginId, "set_enabled", "pluginId");
      const enabled = yield* requireField(input.enabled, "set_enabled", "enabled");
      const plugin = yield* plugins
        .agentSetEnabled({ pluginId, enabled })
        .pipe(Effect.mapError(pluginFailure));
      const fence = yield* makePluginFence;
      return { notice: fence.notice, plugin: pluginView(fence, plugin) };
    }
    default: {
      const pluginId = yield* requireField(input.pluginId, "remove", "pluginId");
      yield* plugins.agentUninstall({ pluginId }).pipe(Effect.mapError(pluginFailure));
      return { removed: pluginId };
    }
  }
});

export const layer = McpToolAccess.toLayer(FwaiPluginsToolkit, {
  fwai_plugins: McpToolAccess.either(
    (input) => READ_ACTIONS.has(input.action),
    McpToolAccess.reads(read),
    McpToolAccess.either(
      (input) => KV_WRITE_ACTIONS.has(input.action),
      // Plugin data, not the environment's configuration: auto mode writes it unasked.
      McpToolAccess.writes(writeKv, { linkedCallers: { refused: "change plugins' data here" } }),
      McpToolAccess.writesEnvironment(manage),
    ),
  ),
});
