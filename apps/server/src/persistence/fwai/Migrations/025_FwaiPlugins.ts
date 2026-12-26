import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: installed plugins and their KV store. A plugin row names the immutable revision on disk it
// serves (none while an agent's first revision waits for the owner) and one it may be waiting on; `kv_seq` is the plugin's KV sequence, bumped by every write
// and stamped on the written key, so a client's expected revision is a compare-and-set.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fwai_plugins (
    plugin_id TEXT PRIMARY KEY NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('local', 'zip', 'url', 'agent')),
    source_ref TEXT,
    enabled INTEGER NOT NULL,
    active_revision TEXT,
    active_manifest_json TEXT,
    approved_permissions_json TEXT NOT NULL,
    approved_csp_json TEXT,
    pending_revision TEXT,
    pending_manifest_json TEXT,
    kv_seq INTEGER NOT NULL,
    integrity_error TEXT,
    installed_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE fwai_plugin_kv (
    plugin_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_by TEXT NOT NULL CHECK (updated_by IN ('plugin', 'agent')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (plugin_id, key),
    FOREIGN KEY (plugin_id) REFERENCES fwai_plugins (plugin_id) ON DELETE CASCADE
  )`;
});
