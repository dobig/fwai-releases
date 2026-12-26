// fwai: the plugin tables (`fwai_plugins`, `fwai_plugin_kv`). Every KV write runs in one
// transaction that checks the active manifest's kvSchema, the quotas and an optional expected
// revision, then bumps the plugin's `kv_seq` and stamps it on the key as its new revision.
import {
  FWAI_PLUGIN_MAX_KV_KEY_BYTES,
  FWAI_PLUGIN_MAX_KV_KEYS,
  FWAI_PLUGIN_MAX_KV_TOTAL_BYTES,
  FWAI_PLUGIN_MAX_KV_VALUE_BYTES,
  FwaiPluginCsp,
  FwaiPluginError,
  type FwaiPluginKvEntry,
  FwaiPluginManifest,
  FwaiPluginPermission,
  type FwaiPluginSourceKind,
  type FwaiPluginSummary,
  fwaiSafeJsonSchemaMatches,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export interface PluginRow {
  readonly plugin_id: string;
  readonly source_kind: FwaiPluginSourceKind;
  readonly source_ref: string | null;
  readonly enabled: number;
  readonly active_revision: string | null;
  readonly active_manifest_json: string | null;
  readonly approved_permissions_json: string;
  readonly approved_csp_json: string | null;
  readonly pending_revision: string | null;
  readonly pending_manifest_json: string | null;
  readonly kv_seq: number;
  readonly integrity_error: string | null;
  readonly installed_at: string;
  readonly updated_at: string;
}

interface KvRow {
  readonly key: string;
  readonly value_json: string;
  readonly revision: number;
  readonly updated_by: "plugin" | "agent";
  readonly updated_at: string;
}

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(FwaiPluginManifest));
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(FwaiPluginManifest));
const decodePermissions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(FwaiPluginPermission)),
);
const decodeCsp = Schema.decodeUnknownOption(Schema.fromJsonString(FwaiPluginCsp));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));
const encodePermissions = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(FwaiPluginPermission)),
);
const encodeCsp = Schema.encodeSync(Schema.fromJsonString(FwaiPluginCsp));

const manifestOf = (json: string | null) =>
  json === null ? null : Option.getOrNull(decodeManifest(json));

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const pluginError = (code: FwaiPluginError["code"], message: string) =>
  new FwaiPluginError({ code, message });

export const summaryOf = (row: PluginRow): FwaiPluginSummary => ({
  id: row.plugin_id,
  sourceKind: row.source_kind,
  sourceRef: row.source_ref,
  enabled: row.enabled === 1,
  activeRevision: row.active_revision,
  manifest: manifestOf(row.active_manifest_json),
  approvedPermissions: Option.getOrElse(decodePermissions(row.approved_permissions_json), () => []),
  approvedCsp:
    row.approved_csp_json === null ? null : Option.getOrNull(decodeCsp(row.approved_csp_json)),
  pendingRevision: row.pending_revision,
  pendingManifest: manifestOf(row.pending_manifest_json),
  kvSeq: row.kv_seq,
  integrityError: row.integrity_error,
  installedAt: row.installed_at,
  updatedAt: row.updated_at,
});

const valueOf = (json: string) => Option.getOrNull(decodeJson(json));

/** Whether a stored value fits the manifest's kvSchema; any key fits when there is none. */
const kvValueFits = (manifest: FwaiPluginManifest | null, key: string, value: unknown): boolean => {
  const schemas = manifest?.kvSchema;
  if (schemas === undefined) return true;
  const schema = Object.hasOwn(schemas, key) ? schemas[key] : undefined;
  return schema !== undefined && fwaiSafeJsonSchemaMatches(schema, value);
};

const entryOf = (row: KvRow, manifest: FwaiPluginManifest | null): FwaiPluginKvEntry => {
  const value = valueOf(row.value_json);
  return {
    key: row.key,
    value,
    revision: row.revision,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    schemaValid: kvValueFits(manifest, row.key, value),
  };
};

export const getPlugin = Effect.fn("FwaiPluginStore.get")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
) {
  const rows = yield* sql<PluginRow>`SELECT * FROM fwai_plugins WHERE plugin_id = ${pluginId}`;
  return rows[0] ?? null;
});

export const listPlugins = Effect.fn("FwaiPluginStore.list")(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<PluginRow>`SELECT * FROM fwai_plugins ORDER BY plugin_id`;
  return rows.map(summaryOf);
});

export const requirePlugin = Effect.fn("FwaiPluginStore.require")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
) {
  const row = yield* getPlugin(sql, pluginId);
  if (row === null) return yield* pluginError("not_found", `No plugin "${pluginId}" is installed.`);
  return row;
});

export interface ActivateInput {
  readonly pluginId: string;
  readonly sourceKind: FwaiPluginSourceKind;
  readonly sourceRef: string | null;
  readonly revision: string;
  readonly manifest: FwaiPluginManifest;
  readonly now: string;
}

/** Installs or replaces the active revision, granting what the manifest asks for. */
export const activate = Effect.fn("FwaiPluginStore.activate")(function* (
  sql: SqlClient.SqlClient,
  input: ActivateInput,
) {
  const manifestJson = encodeManifest(input.manifest);
  const permissionsJson = encodePermissions(input.manifest.permissions);
  const cspJson = input.manifest.csp === undefined ? null : encodeCsp(input.manifest.csp);
  const existing = yield* getPlugin(sql, input.pluginId);
  if (existing === null) {
    // The sequence starts at the install time, so a reinstalled plugin's revisions never repeat.
    const seq = DateTime.toEpochMillis(DateTime.makeUnsafe(input.now));
    yield* sql`INSERT INTO fwai_plugins (
      plugin_id, source_kind, source_ref, enabled, active_revision, active_manifest_json,
      approved_permissions_json, approved_csp_json, pending_revision, pending_manifest_json,
      kv_seq, integrity_error, installed_at, updated_at
    ) VALUES (
      ${input.pluginId}, ${input.sourceKind}, ${input.sourceRef}, 1, ${input.revision},
      ${manifestJson}, ${permissionsJson}, ${cspJson}, NULL, NULL, ${seq}, NULL, ${input.now},
      ${input.now}
    )`;
  } else {
    const keepPending =
      existing.pending_revision !== null && existing.pending_revision !== input.revision;
    yield* sql`UPDATE fwai_plugins SET
      source_kind = ${input.sourceKind},
      source_ref = ${input.sourceRef},
      enabled = CASE WHEN active_revision IS NULL THEN 1 ELSE enabled END,
      active_revision = ${input.revision},
      active_manifest_json = ${manifestJson},
      approved_permissions_json = ${permissionsJson},
      approved_csp_json = ${cspJson},
      pending_revision = ${keepPending ? existing.pending_revision : null},
      pending_manifest_json = ${keepPending ? existing.pending_manifest_json : null},
      integrity_error = NULL,
      updated_at = ${input.now}
    WHERE plugin_id = ${input.pluginId}`;
  }
  return summaryOf((yield* getPlugin(sql, input.pluginId))!);
});

/** Records an agent's revision as pending; a plugin it creates has no active revision yet. */
export const stagePending = Effect.fn("FwaiPluginStore.stagePending")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly pluginId: string;
    readonly revision: string;
    readonly manifest: FwaiPluginManifest;
    readonly now: string;
  },
) {
  const manifestJson = encodeManifest(input.manifest);
  const existing = yield* getPlugin(sql, input.pluginId);
  if (existing === null) {
    const seq = DateTime.toEpochMillis(DateTime.makeUnsafe(input.now));
    yield* sql`INSERT INTO fwai_plugins (
      plugin_id, source_kind, source_ref, enabled, active_revision, active_manifest_json,
      approved_permissions_json, approved_csp_json, pending_revision, pending_manifest_json,
      kv_seq, integrity_error, installed_at, updated_at
    ) VALUES (
      ${input.pluginId}, 'agent', NULL, 0, NULL, NULL, '[]', NULL, ${input.revision},
      ${manifestJson}, ${seq}, NULL, ${input.now}, ${input.now}
    )`;
  } else {
    yield* sql`UPDATE fwai_plugins SET pending_revision = ${input.revision},
      pending_manifest_json = ${manifestJson}, updated_at = ${input.now}
      WHERE plugin_id = ${input.pluginId}`;
  }
  return summaryOf((yield* getPlugin(sql, input.pluginId))!);
});

export const clearPending = Effect.fn("FwaiPluginStore.clearPending")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  now: string,
) {
  yield* sql`UPDATE fwai_plugins SET pending_revision = NULL, pending_manifest_json = NULL,
    updated_at = ${now} WHERE plugin_id = ${pluginId}`;
});

export const setEnabled = Effect.fn("FwaiPluginStore.setEnabled")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  enabled: boolean,
  now: string,
) {
  yield* sql`UPDATE fwai_plugins SET enabled = ${enabled ? 1 : 0}, updated_at = ${now}
    WHERE plugin_id = ${pluginId}`;
});

export const setIntegrityError = Effect.fn("FwaiPluginStore.setIntegrityError")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  message: string,
  now: string,
) {
  yield* sql`UPDATE fwai_plugins SET integrity_error = ${message}, updated_at = ${now}
    WHERE plugin_id = ${pluginId}`;
});

export const clearIntegrityError = Effect.fn("FwaiPluginStore.clearIntegrityError")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  now: string,
) {
  yield* sql`UPDATE fwai_plugins SET integrity_error = NULL, updated_at = ${now}
    WHERE plugin_id = ${pluginId}`;
});

export const deletePlugin = Effect.fn("FwaiPluginStore.delete")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
) {
  yield* sql`DELETE FROM fwai_plugins WHERE plugin_id = ${pluginId}`;
});

export const listKv = Effect.fn("FwaiPluginStore.listKv")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  manifest: FwaiPluginManifest | null,
) {
  const rows = yield* sql<KvRow>`SELECT key, value_json, revision, updated_by, updated_at
    FROM fwai_plugin_kv WHERE plugin_id = ${pluginId} ORDER BY key`;
  return rows.map((row) => entryOf(row, manifest));
});

export const getKv = Effect.fn("FwaiPluginStore.getKv")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  key: string,
  manifest: FwaiPluginManifest | null,
) {
  const rows = yield* sql<KvRow>`SELECT key, value_json, revision, updated_by, updated_at
    FROM fwai_plugin_kv WHERE plugin_id = ${pluginId} AND key = ${key}`;
  return rows[0] === undefined ? null : entryOf(rows[0], manifest);
});

/** Stored keys that `manifest` drops or whose value it no longer accepts. */
export const incompatibleKeys = Effect.fn("FwaiPluginStore.incompatibleKeys")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  manifest: FwaiPluginManifest,
) {
  const entries = yield* listKv(sql, pluginId, manifest);
  return entries.filter((entry) => !entry.schemaValid).map((entry) => entry.key);
});

const utf8Length = (value: string) => new TextEncoder().encode(value).byteLength;

const bumpSeq = Effect.fn("FwaiPluginStore.bumpSeq")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  now: string,
) {
  yield* sql`UPDATE fwai_plugins SET kv_seq = kv_seq + 1, updated_at = ${now}
    WHERE plugin_id = ${pluginId}`;
  const rows = yield* sql<{ readonly kv_seq: number }>`SELECT kv_seq FROM fwai_plugins
    WHERE plugin_id = ${pluginId}`;
  return rows[0]!.kv_seq;
});

const checkExpected = (
  current: number | undefined,
  expectedRevision: number | undefined,
  key: string,
) =>
  expectedRevision === undefined || (current ?? 0) === expectedRevision
    ? Effect.void
    : Effect.fail(
        pluginError(
          "kv_conflict",
          `"${key}" is at revision ${current ?? 0}, not ${expectedRevision}.`,
        ),
      );

export interface KvWriteInput {
  readonly pluginId: string;
  readonly key: string;
  readonly expectedRevision?: number | undefined;
  readonly by: "plugin" | "agent";
  readonly now: string;
}

/** Call inside a transaction: the checks and the write must see the same rows. */
export const setKv = Effect.fn("FwaiPluginStore.setKv")(function* (
  sql: SqlClient.SqlClient,
  input: KvWriteInput & { readonly value: unknown },
) {
  const plugin = yield* requirePlugin(sql, input.pluginId);
  const manifest = manifestOf(plugin.active_manifest_json);
  if (utf8Length(input.key) > FWAI_PLUGIN_MAX_KV_KEY_BYTES || input.key.length === 0) {
    return yield* pluginError("kv_quota", `Keys are 1 to ${FWAI_PLUGIN_MAX_KV_KEY_BYTES} bytes.`);
  }
  const encoded = encodeJson(input.value);
  if (Option.isNone(encoded) || encoded.value === undefined) {
    return yield* pluginError("kv_schema", "Only JSON values can be stored.");
  }
  const valueJson = encoded.value;
  if (manifest?.kvSchema !== undefined && !Object.hasOwn(manifest.kvSchema, input.key)) {
    return yield* pluginError("kv_schema", `The manifest declares no key "${input.key}".`);
  }
  if (!kvValueFits(manifest, input.key, input.value)) {
    return yield* pluginError("kv_schema", `The value does not match "${input.key}"'s schema.`);
  }
  const valueBytes = utf8Length(valueJson);
  if (valueBytes > FWAI_PLUGIN_MAX_KV_VALUE_BYTES) {
    return yield* pluginError(
      "kv_quota",
      `A value is at most ${FWAI_PLUGIN_MAX_KV_VALUE_BYTES} bytes.`,
    );
  }
  const existing = yield* sql<{ readonly revision: number; readonly bytes: number }>`
    SELECT revision, length(CAST(key AS BLOB)) + length(CAST(value_json AS BLOB)) AS bytes
    FROM fwai_plugin_kv WHERE plugin_id = ${input.pluginId} AND key = ${input.key}`;
  yield* checkExpected(existing[0]?.revision, input.expectedRevision, input.key);
  const totals = yield* sql<{ readonly keys: number; readonly bytes: number | null }>`
    SELECT count(*) AS keys,
      sum(length(CAST(key AS BLOB)) + length(CAST(value_json AS BLOB))) AS bytes
    FROM fwai_plugin_kv WHERE plugin_id = ${input.pluginId}`;
  const keys = totals[0]?.keys ?? 0;
  const bytes = totals[0]?.bytes ?? 0;
  if (existing[0] === undefined && keys >= FWAI_PLUGIN_MAX_KV_KEYS) {
    return yield* pluginError(
      "kv_quota",
      `A plugin stores at most ${FWAI_PLUGIN_MAX_KV_KEYS} keys.`,
    );
  }
  const nextBytes = bytes - (existing[0]?.bytes ?? 0) + utf8Length(input.key) + valueBytes;
  if (nextBytes > FWAI_PLUGIN_MAX_KV_TOTAL_BYTES) {
    return yield* pluginError(
      "kv_quota",
      `A plugin stores at most ${FWAI_PLUGIN_MAX_KV_TOTAL_BYTES} bytes.`,
    );
  }
  const revision = yield* bumpSeq(sql, input.pluginId, input.now);
  yield* sql`INSERT INTO fwai_plugin_kv (plugin_id, key, value_json, revision, updated_by, updated_at)
    VALUES (${input.pluginId}, ${input.key}, ${valueJson}, ${revision}, ${input.by}, ${input.now})
    ON CONFLICT (plugin_id, key) DO UPDATE SET value_json = excluded.value_json,
      revision = excluded.revision, updated_by = excluded.updated_by,
      updated_at = excluded.updated_at`;
  const entry: FwaiPluginKvEntry = {
    key: input.key,
    value: input.value,
    revision,
    updatedAt: input.now,
    updatedBy: input.by,
    schemaValid: true,
  };
  return entry;
});

/** Call inside a transaction. Deleting a missing key changes nothing and returns null. */
export const deleteKv = Effect.fn("FwaiPluginStore.deleteKv")(function* (
  sql: SqlClient.SqlClient,
  input: KvWriteInput,
) {
  yield* requirePlugin(sql, input.pluginId);
  const existing = yield* sql<{ readonly revision: number }>`SELECT revision FROM fwai_plugin_kv
    WHERE plugin_id = ${input.pluginId} AND key = ${input.key}`;
  yield* checkExpected(existing[0]?.revision, input.expectedRevision, input.key);
  if (existing[0] === undefined) return null;
  const revision = yield* bumpSeq(sql, input.pluginId, input.now);
  yield* sql`DELETE FROM fwai_plugin_kv WHERE plugin_id = ${input.pluginId} AND key = ${input.key}`;
  return revision;
});

/** Deletes keys in one step of the sequence; returns the new sequence, or null with none. */
export const deleteKeys = Effect.fn("FwaiPluginStore.deleteKeys")(function* (
  sql: SqlClient.SqlClient,
  pluginId: string,
  keys: ReadonlyArray<string>,
  now: string,
) {
  if (keys.length === 0) return null;
  const revision = yield* bumpSeq(sql, pluginId, now);
  yield* sql`DELETE FROM fwai_plugin_kv WHERE plugin_id = ${pluginId} AND ${sql.in("key", keys)}`;
  return revision;
});
