// fwai: plugins — single-file HTML apps the environment server stores as immutable revisions and
// serves into a sandboxed frame, with a guarded bridge to threads, a KV store and text generation.
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { NonNegativeInt, ProjectId, ThreadId } from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";

export const FWAI_PLUGIN_MAX_HTML_BYTES = 5 * 1024 * 1024;
export const FWAI_PLUGIN_MAX_ZIP_BYTES = 10 * 1024 * 1024;
export const FWAI_PLUGIN_MAX_ZIP_ENTRIES = 32;
export const FWAI_PLUGIN_MAX_KV_KEYS = 256;
export const FWAI_PLUGIN_MAX_KV_KEY_BYTES = 128;
export const FWAI_PLUGIN_MAX_KV_VALUE_BYTES = 64 * 1024;
export const FWAI_PLUGIN_MAX_KV_TOTAL_BYTES = 2 * 1024 * 1024;
export const FWAI_PLUGIN_MAX_KV_SCHEMA_KEYS = 32;
export const FWAI_PLUGIN_MAX_KV_SCHEMA_BYTES = 32 * 1024;
export const FWAI_PLUGIN_MAX_MODEL_SYSTEM_BYTES = 8 * 1024;
export const FWAI_PLUGIN_MAX_MODEL_PROMPT_BYTES = 64 * 1024;
export const FWAI_PLUGIN_MAX_MODEL_SCHEMA_BYTES = 16 * 1024;
export const FWAI_PLUGIN_MAX_MODEL_TEXT_BYTES = 32 * 1024;
export const FWAI_PLUGIN_UPLOAD_ROUTE_PREFIX = "/api/fwai/plugins/upload";
export const FWAI_PLUGIN_MAX_TOOLS_JS_BYTES = 256 * 1024;
const FWAI_PLUGIN_MAX_TOOLS = 16;
const FWAI_PLUGIN_MAX_TOOLS_BYTES = 32 * 1024;
const FWAI_PLUGIN_MAX_TOOL_DOMAINS = 16;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const maxBytes = (limit: number) =>
  Schema.makeFilter((value: string) =>
    utf8Bytes(value) <= limit ? true : `Must be at most ${limit} bytes.`,
  );

/** Lower-case letters, digits and hyphens: no path separators, colons or dot segments. */
export const FwaiPluginId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/));
export type FwaiPluginId = typeof FwaiPluginId.Type;

const FWAI_PLUGIN_ICON_IDS = [
  "puzzle",
  "grid",
  "kanban",
  "chart",
  "calendar",
  "terminal",
  "bolt",
  "sparkles",
  "checklist",
  "clock",
  "database",
  "globe",
  "layers",
  "wrench",
  "bookmark",
  "compass",
  "inbox",
  "folder",
  "code",
  "flag",
] as const;
export const FwaiPluginIconId = Schema.Literals(FWAI_PLUGIN_ICON_IDS);
export type FwaiPluginIconId = typeof FwaiPluginIconId.Type;

const FWAI_PLUGIN_PERMISSIONS = [
  "environment:read",
  "threads:read",
  "threads:write",
  "model:generate",
  "storage:kv",
] as const;
export const FwaiPluginPermission = Schema.Literals(FWAI_PLUGIN_PERMISSIONS);
export type FwaiPluginPermission = typeof FwaiPluginPermission.Type;

// Safe JSON Schema: a closed set of keywords with no regular expressions (pattern, format) or
// references, so a hostile schema can neither run a costly regex nor recurse without bound.
const SAFE_SCHEMA_TYPES: ReadonlySet<string> = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);
const SAFE_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "anyOf",
  "oneOf",
]);
const SAFE_SCHEMA_MAX_DEPTH = 8;
const SAFE_SCHEMA_MAX_NODES = 256;
const SAFE_SCHEMA_MAX_LIST = 64;
const SAFE_SCHEMA_MAX_BRANCHES = 8;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isPrimitive = (value: unknown) =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));
const isCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Why a value is not a safe JSON Schema, or undefined when it is one. */
export function fwaiSafeJsonSchemaIssue(schema: unknown): string | undefined {
  let nodes = 0;
  const visit = (node: unknown, depth: number): string | undefined => {
    if (depth > SAFE_SCHEMA_MAX_DEPTH)
      return `Schemas nest at most ${SAFE_SCHEMA_MAX_DEPTH} levels.`;
    nodes += 1;
    if (nodes > SAFE_SCHEMA_MAX_NODES)
      return `Schemas have at most ${SAFE_SCHEMA_MAX_NODES} nodes.`;
    if (!isRecord(node)) return "A schema must be an object.";
    for (const [keyword, value] of Object.entries(node)) {
      if (!SAFE_SCHEMA_KEYWORDS.has(keyword)) return `The keyword "${keyword}" is not allowed.`;
      switch (keyword) {
        case "type":
          if (typeof value !== "string" || !SAFE_SCHEMA_TYPES.has(value)) {
            return "type must be one JSON type name.";
          }
          break;
        case "description":
          if (typeof value !== "string" || value.length > 500) {
            return "description is a string of at most 500 characters.";
          }
          break;
        case "properties": {
          if (!isRecord(value)) return "properties must be an object.";
          const entries = Object.entries(value);
          if (entries.length > SAFE_SCHEMA_MAX_LIST) {
            return `properties has at most ${SAFE_SCHEMA_MAX_LIST} keys.`;
          }
          for (const [name, child] of entries) {
            if (name.length > 128) return "Property names have at most 128 characters.";
            const issue = visit(child, depth + 1);
            if (issue !== undefined) return issue;
          }
          break;
        }
        case "required":
          if (
            !Array.isArray(value) ||
            value.length > SAFE_SCHEMA_MAX_LIST ||
            !value.every((name) => typeof name === "string")
          ) {
            return `required is a list of at most ${SAFE_SCHEMA_MAX_LIST} names.`;
          }
          break;
        case "additionalProperties":
          if (typeof value !== "boolean") return "additionalProperties must be true or false.";
          break;
        case "items": {
          const issue = visit(value, depth + 1);
          if (issue !== undefined) return issue;
          break;
        }
        case "enum":
          if (
            !Array.isArray(value) ||
            value.length === 0 ||
            value.length > SAFE_SCHEMA_MAX_LIST ||
            !value.every(isPrimitive)
          ) {
            return `enum lists 1 to ${SAFE_SCHEMA_MAX_LIST} plain values.`;
          }
          break;
        case "const":
          if (!isPrimitive(value)) return "const must be a plain value.";
          break;
        case "minLength":
        case "maxLength":
        case "minItems":
        case "maxItems":
          if (!isCount(value)) return `${keyword} must be a non-negative integer.`;
          break;
        case "minimum":
        case "maximum":
          if (typeof value !== "number" || !Number.isFinite(value)) {
            return `${keyword} must be a number.`;
          }
          break;
        case "anyOf":
        case "oneOf": {
          if (
            !Array.isArray(value) ||
            value.length === 0 ||
            value.length > SAFE_SCHEMA_MAX_BRANCHES
          ) {
            return `${keyword} has 1 to ${SAFE_SCHEMA_MAX_BRANCHES} branches.`;
          }
          for (const branch of value) {
            const issue = visit(branch, depth + 1);
            if (issue !== undefined) return issue;
          }
          break;
        }
      }
    }
    return undefined;
  };
  return visit(schema, 1);
}

export const FwaiSafeJsonSchema = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((schema) => fwaiSafeJsonSchemaIssue(schema) ?? true),
);
export type FwaiSafeJsonSchema = typeof FwaiSafeJsonSchema.Type;

const isJsonInteger = (value: unknown) => typeof value === "number" && Number.isInteger(value);
const jsonEquals = (left: unknown, right: unknown) => left === right;

/** Whether a JSON value matches a safe schema (one `fwaiSafeJsonSchemaIssue` accepts). */
export function fwaiSafeJsonSchemaMatches(schema: FwaiSafeJsonSchema, value: unknown): boolean {
  const type = schema.type;
  if (typeof type === "string") {
    const matches =
      type === "null"
        ? value === null
        : type === "array"
          ? Array.isArray(value)
          : type === "object"
            ? isRecord(value)
            : type === "integer"
              ? isJsonInteger(value)
              : type === "number"
                ? typeof value === "number" && Number.isFinite(value)
                : typeof value === type;
    if (!matches) return false;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => jsonEquals(option, value))) {
    return false;
  }
  if (Object.hasOwn(schema, "const") && !jsonEquals(schema.const, value)) return false;
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && length > schema.maxLength) return false;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (isRecord(schema.items)) {
      const items = schema.items;
      if (!value.every((item) => fwaiSafeJsonSchemaMatches(items, item))) return false;
    }
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (typeof name === "string" && !Object.hasOwn(value, name)) return false;
      }
    }
    for (const [name, child] of Object.entries(value)) {
      const propertySchema = Object.hasOwn(properties, name) ? properties[name] : undefined;
      if (isRecord(propertySchema)) {
        if (!fwaiSafeJsonSchemaMatches(propertySchema, child)) return false;
      } else if (schema.additionalProperties === false) {
        return false;
      }
    }
  }
  if (Array.isArray(schema.anyOf)) {
    if (
      !schema.anyOf.some((branch) => isRecord(branch) && fwaiSafeJsonSchemaMatches(branch, value))
    ) {
      return false;
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter(
      (branch) => isRecord(branch) && fwaiSafeJsonSchemaMatches(branch, value),
    ).length;
    if (matched !== 1) return false;
  }
  return true;
}

const CspDomains = Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(
  Schema.isMaxLength(32),
);
/** Origins with a scheme, as MCP apps declare them; the server drops the manifest otherwise. */
export const FwaiPluginCsp = Schema.Struct({
  connectDomains: Schema.optionalKey(CspDomains),
  resourceDomains: Schema.optionalKey(CspDomains),
  frameDomains: Schema.optionalKey(CspDomains),
  baseUriDomains: Schema.optionalKey(CspDomains),
});
export type FwaiPluginCsp = typeof FwaiPluginCsp.Type;

export const FwaiPluginKvKey = Schema.String.check(
  Schema.isMinLength(1),
  maxBytes(FWAI_PLUGIN_MAX_KV_KEY_BYTES),
);

const KvSchemaRecord = Schema.Record(FwaiPluginKvKey, FwaiSafeJsonSchema).check(
  Schema.makeFilter((record) => {
    if (Object.keys(record).length > FWAI_PLUGIN_MAX_KV_SCHEMA_KEYS) {
      return `kvSchema names at most ${FWAI_PLUGIN_MAX_KV_SCHEMA_KEYS} keys.`;
    }
    return utf8Bytes(JSON.stringify(record)) <= FWAI_PLUGIN_MAX_KV_SCHEMA_BYTES
      ? true
      : `kvSchema is at most ${FWAI_PLUGIN_MAX_KV_SCHEMA_BYTES} bytes.`;
  }),
);

// C0 and C1 controls and the bidi override and isolate characters, which can make text that the
// review shows differ from what a model reads, and the U+2028/U+2029 line breaks. Only
// descriptions may hold a newline, and only as \n.
const UNSAFE_TEXT = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u;
const UNSAFE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u;
const plainLine = Schema.makeFilter((value: string) =>
  UNSAFE_LINE.test(value) ? "Must not hold control or bidi characters." : true,
);
const plainText = Schema.makeFilter((value: string) =>
  UNSAFE_TEXT.test(value) ? "Must not hold control or bidi characters but newlines." : true,
);

/** Why a tool's inputSchema holds unsafe text, in property names, enum and const strings, or descriptions. */
function toolSchemaTextIssue(node: unknown): string | undefined {
  if (!isRecord(node)) return undefined;
  const line = (value: unknown) => typeof value === "string" && UNSAFE_LINE.test(value);
  if (typeof node.description === "string" && UNSAFE_TEXT.test(node.description)) {
    return "Schema descriptions must not hold control or bidi characters but newlines.";
  }
  if (line(node.const) || (Array.isArray(node.enum) && node.enum.some(line))) {
    return "enum and const strings must not hold control or bidi characters.";
  }
  const children: Array<unknown> = [];
  if (isRecord(node.properties)) {
    for (const [name, child] of Object.entries(node.properties)) {
      if (UNSAFE_LINE.test(name)) return "Property names must not hold control or bidi characters.";
      children.push(child);
    }
  }
  if (Array.isArray(node.required) && node.required.some(line)) {
    return "required names must not hold control or bidi characters.";
  }
  children.push(node.items);
  if (Array.isArray(node.anyOf)) children.push(...node.anyOf);
  if (Array.isArray(node.oneOf)) children.push(...node.oneOf);
  for (const child of children) {
    const issue = toolSchemaTextIssue(child);
    if (issue !== undefined) return issue;
  }
  return undefined;
}

export const FwaiPluginToolName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]*$/),
  Schema.isMaxLength(32),
);

/** One function `tools.js` exports for sessions, as the manifest declares it. */
export const FwaiPluginTool = Schema.Struct({
  name: FwaiPluginToolName,
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(60), plainLine)),
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(600), plainText),
  inputSchema: FwaiSafeJsonSchema.check(
    Schema.makeFilter((schema) =>
      schema.type === "object" ? true : 'inputSchema has type "object".',
    ),
    Schema.makeFilter((schema) => toolSchemaTextIssue(schema) ?? true),
  ),
  /** Held to it on the server: no storage writes, and fetch only with GET and HEAD. */
  readOnly: Schema.optionalKey(Schema.Boolean),
});
export type FwaiPluginTool = typeof FwaiPluginTool.Type;

const FwaiPluginTools = Schema.Array(FwaiPluginTool).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(FWAI_PLUGIN_MAX_TOOLS),
  Schema.makeFilter((tools) =>
    new Set(tools.map((tool) => tool.name)).size === tools.length ? true : "Tool names are unique.",
  ),
  Schema.makeFilter((tools) =>
    utf8Bytes(JSON.stringify(tools)) <= FWAI_PLUGIN_MAX_TOOLS_BYTES
      ? true
      : `tools is at most ${FWAI_PLUGIN_MAX_TOOLS_BYTES} bytes.`,
  ),
);

const RESERVED_SUFFIXES = [".localhost", ".local", ".internal"];

/** Why an entry is not an https origin on a public host name, or undefined when it is one. */
function fwaiPluginToolDomainIssue(entry: string): string | undefined {
  if (!URL.canParse(entry)) return `${entry} is not a URL.`;
  const url = new URL(entry);
  if (url.origin !== entry) return `${entry} is not an origin such as https://api.example.com.`;
  if (url.protocol !== "https:") return `${entry} is not https.`;
  if (url.port !== "") return `${entry} names a port.`;
  const host = url.hostname;
  if (host.endsWith(".")) return `${entry} ends with a dot.`;
  if (host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) return `${entry} is an address.`;
  if (host.split(".").length < 2) return `${entry} is not a public host name.`;
  if (host === "localhost" || RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return `${entry} is not a public host name.`;
  }
  return undefined;
}

/** The origins a plugin's tools may fetch; separate from `csp`, which governs the page. */
const FwaiPluginToolDomains = Schema.Array(
  Schema.String.check(
    Schema.isMaxLength(256),
    Schema.makeFilter((entry: string) => fwaiPluginToolDomainIssue(entry) ?? true),
  ),
).check(Schema.isMinLength(1), Schema.isMaxLength(FWAI_PLUGIN_MAX_TOOL_DOMAINS));

export const FwaiPluginManifest = Schema.Struct({
  id: FwaiPluginId,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
  /** Defaults to "puzzle". */
  icon: Schema.optionalKey(FwaiPluginIconId),
  entry: Schema.Literal("index.html"),
  permissions: Schema.Array(FwaiPluginPermission).check(
    Schema.isMaxLength(FWAI_PLUGIN_PERMISSIONS.length),
  ),
  csp: Schema.optionalKey(FwaiPluginCsp),
  agentGuide: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
  /** The exact keys the plugin stores and the shape of each value. */
  kvSchema: Schema.optionalKey(KvSchemaRecord),
  /** Functions `tools.js` gives sessions; present exactly when the package has `tools.js`. */
  tools: Schema.optionalKey(FwaiPluginTools),
  /** Only with `tools`: the https origins its tools may reach. */
  toolDomains: Schema.optionalKey(FwaiPluginToolDomains),
});
export type FwaiPluginManifest = typeof FwaiPluginManifest.Type;

export const FwaiPluginSourceKind = Schema.Literals(["local", "zip", "url", "agent"]);
export type FwaiPluginSourceKind = typeof FwaiPluginSourceKind.Type;

export const FwaiPluginSummary = Schema.Struct({
  id: FwaiPluginId,
  sourceKind: FwaiPluginSourceKind,
  sourceRef: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  /** Null while an agent's first revision waits for the owner. */
  activeRevision: Schema.NullOr(Schema.String),
  manifest: Schema.NullOr(FwaiPluginManifest),
  approvedPermissions: Schema.Array(FwaiPluginPermission),
  approvedCsp: Schema.NullOr(FwaiPluginCsp),
  /** A revision an agent staged, waiting for the owner. */
  pendingRevision: Schema.NullOr(Schema.String),
  pendingManifest: Schema.NullOr(FwaiPluginManifest),
  kvSeq: Schema.Number,
  /** Set when the stored files no longer hash to the active revision; the plugin stops loading. */
  integrityError: Schema.NullOr(Schema.String),
  installedAt: Schema.String,
  updatedAt: Schema.String,
});
export type FwaiPluginSummary = typeof FwaiPluginSummary.Type;

export const FwaiPluginInspection = Schema.Struct({
  /** The staged source `confirmInstall` takes; absent for a pending revision. */
  inspectionId: Schema.optionalKey(Schema.String),
  contentRevision: Schema.String,
  manifest: FwaiPluginManifest,
  existingPlugin: Schema.NullOr(FwaiPluginSummary),
  permissionDiff: Schema.Struct({
    added: Schema.Array(FwaiPluginPermission),
    removed: Schema.Array(FwaiPluginPermission),
  }),
  agentGuideDiff: Schema.Struct({
    changed: Schema.Boolean,
    before: Schema.NullOr(Schema.String),
    after: Schema.NullOr(Schema.String),
  }),
  kvSchemaDiff: Schema.Struct({
    added: Schema.Array(Schema.String),
    removed: Schema.Array(Schema.String),
    changed: Schema.Array(Schema.String),
  }),
  /** Stored keys the new kvSchema drops or whose value it no longer accepts. */
  incompatibleKvKeys: Schema.Array(Schema.String),
  /** The KV sequence these keys were read at; `delete_incompatible` must name it. */
  inspectedKvSeq: Schema.NullOr(Schema.Number),
  /** Present when either revision has tools; `changed` compares title, description, inputSchema and readOnly. */
  toolsDiff: Schema.optionalKey(
    Schema.Struct({
      added: Schema.Array(Schema.String),
      removed: Schema.Array(Schema.String),
      changed: Schema.Array(Schema.String),
      /** Only against an active revision: `tools.js` is not the code that runs now. */
      codeChanged: Schema.Boolean,
    }),
  ),
  toolDomainsDiff: Schema.optionalKey(
    Schema.Struct({ added: Schema.Array(Schema.String), removed: Schema.Array(Schema.String) }),
  ),
});
export type FwaiPluginInspection = typeof FwaiPluginInspection.Type;

export const FwaiPluginIncompatibleKvAction = Schema.Literals(["keep", "delete_incompatible"]);
export type FwaiPluginIncompatibleKvAction = typeof FwaiPluginIncompatibleKvAction.Type;

export const FwaiPluginKvEntry = Schema.Struct({
  key: Schema.String,
  value: Schema.Unknown,
  revision: Schema.Number,
  updatedAt: Schema.String,
  updatedBy: Schema.Literals(["plugin", "agent"]),
  /** Whether the value still matches the active manifest's kvSchema. */
  schemaValid: Schema.Boolean,
});
export type FwaiPluginKvEntry = typeof FwaiPluginKvEntry.Type;

export const FwaiPluginErrorCode = Schema.Literals([
  "not_found",
  "invalid_source",
  "invalid_manifest",
  "too_large",
  "forbidden_source",
  "fetch_failed",
  "revision_mismatch",
  "kv_seq_mismatch",
  "kv_conflict",
  "kv_quota",
  "kv_schema",
  "permission_denied",
  "disabled",
  "integrity_error",
  "rate_limited",
  "unsupported",
  "model_failed",
  "agent_forbidden",
]);
export type FwaiPluginErrorCode = typeof FwaiPluginErrorCode.Type;

export class FwaiPluginError extends Schema.TaggedError<FwaiPluginError>()("FwaiPluginError", {
  code: FwaiPluginErrorCode,
  message: Schema.String,
}) {}

const error = Schema.Union([FwaiPluginError, EnvironmentAuthorizationError]);

export const FwaiPluginSource = Schema.Union([
  Schema.TaggedStruct("zip", { uploadId: Schema.String.check(Schema.isUUID()) }),
  Schema.TaggedStruct("url", { url: Schema.String.check(Schema.isMaxLength(2048)) }),
  Schema.TaggedStruct("local", { path: Schema.String.check(Schema.isMaxLength(4096)) }),
]);
export type FwaiPluginSource = typeof FwaiPluginSource.Type;

const PluginRef = { pluginId: FwaiPluginId };
/** Sent by clients that show a package's tools; a revision with tools is refused without it. */
const ToolsReview = { reviewedTools: Schema.optionalKey(Schema.Literal(true)) };
const KvGuard = {
  incompatibleKvAction: Schema.optionalKey(FwaiPluginIncompatibleKvAction),
  /** Required with `delete_incompatible`: the `inspectedKvSeq` the owner saw. */
  expectedKvSeq: Schema.optionalKey(Schema.Number),
};

export const FwaiPluginPrepareZipUploadInput = Schema.Struct({
  sizeBytes: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(FWAI_PLUGIN_MAX_ZIP_BYTES),
  ),
});
export const FwaiPluginPrepareZipUploadResult = Schema.Struct({
  uploadId: Schema.String,
  relativeUrl: Schema.String.check(Schema.isPattern(/^\/api\/fwai\/plugins\/upload\/[\w.-]+$/u)),
  expiresAt: Schema.Number,
});
export type FwaiPluginPrepareZipUploadResult = typeof FwaiPluginPrepareZipUploadResult.Type;

export const FwaiPluginInspectSourceInput = Schema.Struct({ source: FwaiPluginSource });
export const FwaiPluginConfirmInstallInput = Schema.Struct({
  inspectionId: Schema.String,
  expectedRevision: Schema.String,
  ...KvGuard,
  ...ToolsReview,
});
export type FwaiPluginConfirmInstallInput = typeof FwaiPluginConfirmInstallInput.Type;
export const FwaiPluginRefInput = Schema.Struct(PluginRef);
export const FwaiPluginApprovePendingInput = Schema.Struct({
  ...PluginRef,
  expectedRevision: Schema.String,
  ...KvGuard,
  ...ToolsReview,
});
export type FwaiPluginApprovePendingInput = typeof FwaiPluginApprovePendingInput.Type;
export const FwaiPluginSetEnabledInput = Schema.Struct({ ...PluginRef, enabled: Schema.Boolean });
export const FwaiPluginListResult = Schema.Struct({ plugins: Schema.Array(FwaiPluginSummary) });
export type FwaiPluginListResult = typeof FwaiPluginListResult.Type;

/** With a plugin, the snapshot also carries its KV entries and later events their changes. */
export const FwaiPluginSubscribeInput = Schema.Struct({
  pluginId: Schema.optionalKey(FwaiPluginId),
});
export type FwaiPluginSubscribeInput = typeof FwaiPluginSubscribeInput.Type;

export const FwaiPluginEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", {
    plugins: Schema.Array(FwaiPluginSummary),
    kv: Schema.optionalKey(Schema.Array(FwaiPluginKvEntry)),
  }),
  Schema.TaggedStruct("plugin", { plugin: FwaiPluginSummary }),
  Schema.TaggedStruct("removed", { pluginId: FwaiPluginId }),
  Schema.TaggedStruct("kv", {
    pluginId: FwaiPluginId,
    key: Schema.String,
    revision: Schema.Number,
    entry: Schema.optionalKey(FwaiPluginKvEntry),
    deleted: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
export type FwaiPluginEvent = typeof FwaiPluginEvent.Type;

const Limit = Schema.optionalKey(
  NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
);
export const FwaiPluginBridgeReadOp = Schema.Union([
  Schema.TaggedStruct("environment.getInfo", {}),
  Schema.TaggedStruct("threads.list", { limit: Limit }),
  Schema.TaggedStruct("threads.getMessages", { threadId: ThreadId, limit: Limit }),
  Schema.TaggedStruct("storage.get", { key: FwaiPluginKvKey }),
  Schema.TaggedStruct("storage.list", {}),
]);
export type FwaiPluginBridgeReadOp = typeof FwaiPluginBridgeReadOp.Type;

export const FwaiPluginThreadEntry = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  updatedAt: Schema.optionalKey(Schema.String),
});
export const FwaiPluginThreadMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  createdAt: Schema.optionalKey(Schema.String),
});

export const FwaiPluginBridgeReadResult = Schema.Union([
  Schema.TaggedStruct("environment.getInfo", { id: Schema.String, name: Schema.String }),
  Schema.TaggedStruct("threads.list", { threads: Schema.Array(FwaiPluginThreadEntry) }),
  Schema.TaggedStruct("threads.getMessages", {
    messages: Schema.Array(FwaiPluginThreadMessage),
  }),
  Schema.TaggedStruct("storage.get", { entry: Schema.NullOr(FwaiPluginKvEntry) }),
  Schema.TaggedStruct("storage.list", { entries: Schema.Array(FwaiPluginKvEntry) }),
]);
export type FwaiPluginBridgeReadResult = typeof FwaiPluginBridgeReadResult.Type;

const ExpectedRevision = Schema.optionalKey(Schema.Number);
export const FwaiPluginBridgeWriteOp = Schema.Union([
  Schema.TaggedStruct("storage.set", {
    key: FwaiPluginKvKey,
    value: Schema.Unknown,
    expectedRevision: ExpectedRevision,
  }),
  Schema.TaggedStruct("storage.delete", {
    key: FwaiPluginKvKey,
    expectedRevision: ExpectedRevision,
  }),
  Schema.TaggedStruct("threads.create", {
    projectId: ProjectId,
    message: Schema.String.check(
      Schema.isMinLength(1),
      maxBytes(FWAI_PLUGIN_MAX_MODEL_PROMPT_BYTES),
    ),
  }),
  Schema.TaggedStruct("threads.sendMessage", {
    threadId: ThreadId,
    text: Schema.String.check(Schema.isMinLength(1), maxBytes(FWAI_PLUGIN_MAX_MODEL_PROMPT_BYTES)),
  }),
]);
export type FwaiPluginBridgeWriteOp = typeof FwaiPluginBridgeWriteOp.Type;

export const FwaiPluginBridgeWriteResult = Schema.Union([
  Schema.TaggedStruct("storage.set", { revision: Schema.Number }),
  Schema.TaggedStruct("storage.delete", { revision: Schema.Number }),
  Schema.TaggedStruct("threads.create", { threadId: ThreadId }),
  Schema.TaggedStruct("threads.sendMessage", { threadId: ThreadId }),
]);
export type FwaiPluginBridgeWriteResult = typeof FwaiPluginBridgeWriteResult.Type;

export const FwaiPluginBridgeReadInput = Schema.Struct({
  ...PluginRef,
  op: FwaiPluginBridgeReadOp,
});
export const FwaiPluginBridgeWriteInput = Schema.Struct({
  ...PluginRef,
  op: FwaiPluginBridgeWriteOp,
});

export const FwaiPluginModelGenerateInput = Schema.Struct({
  ...PluginRef,
  system: Schema.optionalKey(Schema.String.check(maxBytes(FWAI_PLUGIN_MAX_MODEL_SYSTEM_BYTES))),
  prompt: Schema.String.check(Schema.isMinLength(1), maxBytes(FWAI_PLUGIN_MAX_MODEL_PROMPT_BYTES)),
  jsonSchema: Schema.optionalKey(
    FwaiSafeJsonSchema.check(
      Schema.makeFilter((schema) =>
        utf8Bytes(JSON.stringify(schema)) <= FWAI_PLUGIN_MAX_MODEL_SCHEMA_BYTES
          ? true
          : `jsonSchema is at most ${FWAI_PLUGIN_MAX_MODEL_SCHEMA_BYTES} bytes.`,
      ),
    ),
  ),
  /** Defaults to the environment's text generation model. */
  modelSelection: Schema.optionalKey(ModelSelection),
});
export type FwaiPluginModelGenerateInput = typeof FwaiPluginModelGenerateInput.Type;
export const FwaiPluginModelGenerateResult = Schema.Struct({
  text: Schema.String,
  /** The parsed reply when the request named a jsonSchema. */
  json: Schema.optionalKey(Schema.Unknown),
});
export type FwaiPluginModelGenerateResult = typeof FwaiPluginModelGenerateResult.Type;

/** The signed document a client frames: one plugin's active revision. */
export const FwaiPluginAssetResource = Schema.TaggedStruct("fwai-plugin", {
  pluginId: FwaiPluginId,
  contentRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  mcpAppDocumentId: Schema.String.check(Schema.isUUID()),
});
export type FwaiPluginAssetResource = typeof FwaiPluginAssetResource.Type;

export const FWAI_PLUGIN_WS_METHODS = {
  pluginsPrepareZipUpload: "fwai.plugins.prepareZipUpload",
  pluginsInspectSource: "fwai.plugins.inspectSource",
  pluginsConfirmInstall: "fwai.plugins.confirmInstall",
  pluginsInspectPendingRevision: "fwai.plugins.inspectPendingRevision",
  pluginsApprovePendingRevision: "fwai.plugins.approvePendingRevision",
  pluginsDiscardPendingRevision: "fwai.plugins.discardPendingRevision",
  pluginsSetEnabled: "fwai.plugins.setEnabled",
  pluginsUninstall: "fwai.plugins.uninstall",
  pluginsSubscribe: "fwai.plugins.subscribe",
  pluginsList: "fwai.plugins.list",
  pluginsBridgeRead: "fwai.plugins.bridgeRead",
  pluginsBridgeWrite: "fwai.plugins.bridgeWrite",
  pluginsBridgeModelGenerate: "fwai.plugins.bridgeModelGenerate",
} as const;
const M = FWAI_PLUGIN_WS_METHODS;

export const FWAI_PLUGIN_RPCS = [
  Rpc.make(M.pluginsPrepareZipUpload, {
    payload: FwaiPluginPrepareZipUploadInput,
    success: FwaiPluginPrepareZipUploadResult,
    error,
  }),
  Rpc.make(M.pluginsInspectSource, {
    payload: FwaiPluginInspectSourceInput,
    success: FwaiPluginInspection,
    error,
  }),
  Rpc.make(M.pluginsConfirmInstall, {
    payload: FwaiPluginConfirmInstallInput,
    success: FwaiPluginSummary,
    error,
  }),
  Rpc.make(M.pluginsInspectPendingRevision, {
    payload: FwaiPluginRefInput,
    success: FwaiPluginInspection,
    error,
  }),
  Rpc.make(M.pluginsApprovePendingRevision, {
    payload: FwaiPluginApprovePendingInput,
    success: FwaiPluginSummary,
    error,
  }),
  Rpc.make(M.pluginsDiscardPendingRevision, {
    payload: FwaiPluginRefInput,
    success: FwaiPluginSummary,
    error,
  }),
  Rpc.make(M.pluginsSetEnabled, {
    payload: FwaiPluginSetEnabledInput,
    success: FwaiPluginSummary,
    error,
  }),
  Rpc.make(M.pluginsUninstall, { payload: FwaiPluginRefInput, error }),
  Rpc.make(M.pluginsSubscribe, {
    payload: FwaiPluginSubscribeInput,
    success: FwaiPluginEvent,
    error,
    stream: true,
  }),
  Rpc.make(M.pluginsList, { payload: Schema.Struct({}), success: FwaiPluginListResult, error }),
  Rpc.make(M.pluginsBridgeRead, {
    payload: FwaiPluginBridgeReadInput,
    success: FwaiPluginBridgeReadResult,
    error,
  }),
  Rpc.make(M.pluginsBridgeWrite, {
    payload: FwaiPluginBridgeWriteInput,
    success: FwaiPluginBridgeWriteResult,
    error,
  }),
  Rpc.make(M.pluginsBridgeModelGenerate, {
    payload: FwaiPluginModelGenerateInput,
    success: FwaiPluginModelGenerateResult,
    error,
  }),
] as const;

/** Owner only: none of these is on `ThreadAccessPolicy`'s collaborator allowlist. */
export const FWAI_PLUGIN_RPC_SCOPES = {
  [M.pluginsPrepareZipUpload]: AuthSettingsWriteScope,
  [M.pluginsInspectSource]: AuthSettingsWriteScope,
  [M.pluginsConfirmInstall]: AuthSettingsWriteScope,
  [M.pluginsInspectPendingRevision]: AuthSettingsWriteScope,
  [M.pluginsApprovePendingRevision]: AuthSettingsWriteScope,
  [M.pluginsDiscardPendingRevision]: AuthSettingsWriteScope,
  [M.pluginsSetEnabled]: AuthSettingsWriteScope,
  [M.pluginsUninstall]: AuthSettingsWriteScope,
  [M.pluginsSubscribe]: AuthOrchestrationReadScope,
  [M.pluginsList]: AuthOrchestrationReadScope,
  [M.pluginsBridgeRead]: AuthOrchestrationReadScope,
  [M.pluginsBridgeWrite]: AuthOrchestrationOperateScope,
  [M.pluginsBridgeModelGenerate]: AuthOrchestrationOperateScope,
} as const satisfies Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>;
