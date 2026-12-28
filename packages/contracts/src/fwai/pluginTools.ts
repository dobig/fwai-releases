// fwai: `fwai_plugins`, the MCP tool agents read plugins' contracts and data with, change data
// through compare-and-set and stage new plugin revisions for the owner's approval. Every string a
// plugin controls comes back inside one per-call fence (`notice` names it).
import * as Schema from "effect/Schema";

import { NonNegativeInt } from "../baseSchemas.ts";
import {
  FwaiPluginId,
  FwaiPluginIconId,
  FwaiPluginKvKey,
  FwaiPluginPermission,
  FwaiPluginSourceKind,
} from "./plugins.ts";

const FWAI_PLUGINS_TOOL_ACTIONS = [
  "guide",
  "list",
  "get",
  "create_or_update",
  "set_enabled",
  "remove",
  "kv_list",
  "kv_get",
  "kv_set",
  "kv_delete",
] as const;
export const FwaiPluginsToolAction = Schema.Literals(FWAI_PLUGINS_TOOL_ACTIONS);
export type FwaiPluginsToolAction = typeof FwaiPluginsToolAction.Type;

export const FwaiPluginsToolInput = Schema.Struct({
  action: FwaiPluginsToolAction,
  pluginId: Schema.optional(FwaiPluginId),
  manifest: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)).annotate({
    description:
      'create_or_update: manifest.json as an object: id, name, version, entry "index.html", permissions, and optional description, icon, csp, agentGuide, kvSchema, tools, toolDomains.',
  }),
  indexHtml: Schema.optional(Schema.String).annotate({
    description: "create_or_update: the whole single-file app, at most 5 MiB.",
  }),
  toolsJs: Schema.optional(Schema.String).annotate({
    description:
      "create_or_update: tools.js, the ES module exporting the functions manifest.tools declares; exactly when manifest.tools is set.",
  }),
  enabled: Schema.optional(Schema.Boolean),
  key: Schema.optional(FwaiPluginKvKey),
  prefix: Schema.optional(Schema.String).annotate({
    description: "kv_list: only keys that start with this.",
  }),
  value: Schema.optional(Schema.Unknown).annotate({
    description: "kv_set: the JSON value, matching the key's kvSchema.",
  }),
  expectedRevision: Schema.optional(NonNegativeInt).annotate({
    description:
      "kv_set, kv_delete (required): 0 for a key that does not exist yet, else the revision you just read.",
  }),
});
export type FwaiPluginsToolInput = typeof FwaiPluginsToolInput.Type;

const Notice = Schema.String;

/** A manifest as agents read it: free text, csp and kvSchema fenced. */
export const FwaiPluginsToolManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  description: Schema.NullOr(Schema.String),
  icon: Schema.NullOr(FwaiPluginIconId),
  permissions: Schema.Array(FwaiPluginPermission),
  /** JSON, fenced. */
  csp: Schema.NullOr(Schema.String),
  agentGuide: Schema.NullOr(Schema.String),
  /** JSON, fenced. */
  kvSchema: Schema.NullOr(Schema.String),
  /** The tools sessions can call, with their full inputSchema, as fenced JSON: active ones only. */
  tools: Schema.optionalKey(Schema.String),
  /** How many tools a revision waiting for approval declares. */
  toolCount: Schema.optionalKey(Schema.Number),
});
export type FwaiPluginsToolManifest = typeof FwaiPluginsToolManifest.Type;

export const FwaiPluginsToolListEntry = Schema.Struct({
  id: FwaiPluginId,
  name: Schema.String,
  version: Schema.String,
  enabled: Schema.Boolean,
  sourceKind: FwaiPluginSourceKind,
  hasPendingRevision: Schema.Boolean,
  /** Granted `storage:kv`. */
  kvStorage: Schema.Boolean,
  agentGuideSummary: Schema.NullOr(Schema.String),
  kvKeys: Schema.Array(Schema.String),
  /** The tools sessions can call now, with their full inputSchema, as fenced JSON. */
  tools: Schema.optionalKey(Schema.String),
  /** How many tools the revision waiting for approval declares. */
  pendingToolCount: Schema.optionalKey(Schema.Number),
});
export type FwaiPluginsToolListEntry = typeof FwaiPluginsToolListEntry.Type;

export const FwaiPluginsToolPlugin = Schema.Struct({
  id: FwaiPluginId,
  sourceKind: FwaiPluginSourceKind,
  enabled: Schema.Boolean,
  activeRevision: Schema.NullOr(Schema.String),
  approvedPermissions: Schema.Array(FwaiPluginPermission),
  integrityError: Schema.NullOr(Schema.String),
  manifest: Schema.NullOr(FwaiPluginsToolManifest),
  pendingRevision: Schema.NullOr(Schema.String),
  pendingManifest: Schema.NullOr(FwaiPluginsToolManifest),
});
export type FwaiPluginsToolPlugin = typeof FwaiPluginsToolPlugin.Type;

export const FwaiPluginsToolKvEntry = Schema.Struct({
  key: Schema.String,
  /** JSON, fenced. */
  value: Schema.String,
  revision: Schema.Number,
  updatedAt: Schema.String,
  updatedBy: Schema.Literals(["plugin", "agent"]),
  schemaValid: Schema.Boolean,
});
export type FwaiPluginsToolKvEntry = typeof FwaiPluginsToolKvEntry.Type;

export const FwaiPluginsToolResult = Schema.Union([
  /** How to write a plugin: our own text, so not fenced. */
  Schema.Struct({ guide: Schema.String }),
  Schema.Struct({ notice: Notice, plugins: Schema.Array(FwaiPluginsToolListEntry) }),
  Schema.Struct({ notice: Notice, plugin: FwaiPluginsToolPlugin }),
  Schema.Struct({ notice: Notice, entries: Schema.Array(FwaiPluginsToolKvEntry) }),
  Schema.Struct({ notice: Notice, exists: Schema.Literal(true), entry: FwaiPluginsToolKvEntry }),
  Schema.Struct({ exists: Schema.Literal(false), revision: Schema.Literal(0) }),
  Schema.Struct({ revision: Schema.Number, deleted: Schema.Boolean }),
  Schema.Struct({
    staged: Schema.Struct({
      pluginId: FwaiPluginId,
      pendingRevision: Schema.String,
      activeRevision: Schema.NullOr(Schema.String),
    }),
    message: Schema.String,
  }),
  Schema.Struct({ removed: FwaiPluginId }),
]);
export type FwaiPluginsToolResult = typeof FwaiPluginsToolResult.Type;
