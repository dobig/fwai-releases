// fwai: plugins — installs from each source, the swapped-package and tampered-file checks, the
// KV store's compare-and-set and quotas, agents' pending revisions, and the KV sequence guard on
// deleting keys an upgrade drops.
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type FwaiPluginEvent,
  type FwaiPluginManifest,
  ThreadShareId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  FwaiPluginService,
  layer as pluginsLayer,
  type PluginCaller,
} from "./FwaiPluginService.ts";

const owner: PluginCaller = { sessionId: AuthSessionId.make("session-owner") };
const collaborator: PluginCaller = {
  sessionId: AuthSessionId.make("session-bob"),
  principal: {
    accountId: "user-bob",
    organization: null,
    shareIds: [ThreadShareId.make("share:account:user-bob")],
  },
};

const layer = pluginsLayer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      SqlitePersistence.layerMemory,
      SecureRandom.layerWebCrypto,
      ServerSettings.ServerSettingsService.layerTest({ fwaiPluginsEnabled: true }),
      ServerConfig.layerTest(process.cwd(), { prefix: "fwai-plugins-test-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      NodeServices.layer,
    ),
  ),
);

const manifest = (overrides: Partial<FwaiPluginManifest> = {}): FwaiPluginManifest => ({
  id: "board",
  name: "Board",
  version: "1.0.0",
  entry: "index.html",
  permissions: ["storage:kv"],
  ...overrides,
});

const pluginFolder = Effect.fn("test.pluginFolder")(function* (
  value: FwaiPluginManifest | Record<string, unknown>,
  html = "<!doctype html><p>board</p>",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-plugin-src-" });
  yield* fs.writeFileString(path.join(directory, "manifest.json"), JSON.stringify(value));
  yield* fs.writeFileString(path.join(directory, "index.html"), html);
  return directory;
});

const install = Effect.fn("test.install")(function* (
  value: FwaiPluginManifest,
  html?: string,
  guard: {
    readonly incompatibleKvAction?: "keep" | "delete_incompatible";
    readonly expectedKvSeq?: number;
  } = {},
) {
  const plugins = yield* FwaiPluginService;
  const inspection = yield* plugins.inspectSource(owner, {
    source: { _tag: "local", path: yield* pluginFolder(value, html) },
  });
  return yield* plugins.confirmInstall(owner, {
    inspectionId: inspection.inspectionId!,
    expectedRevision: inspection.contentRevision,
    ...guard,
  });
});

const failureCode = <A, E extends { readonly code?: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) =>
      Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
        ? (exit.cause.reasons[0].error as { readonly code?: string }).code
        : "succeeded",
    ),
  );

// Minimal stored-entry zip writer; `mode` sets the Unix file type of an entry.
const zip = (entries: ReadonlyArray<{ name: string; data: string; mode?: number }>) => {
  const locals: Array<Buffer> = [];
  const centrals: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data);
    const crc = NodeZlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = centrals.reduce((size, part) => size + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, end]));
};

const uploadZip = Effect.fn("test.uploadZip")(function* (bytes: Uint8Array) {
  const plugins = yield* FwaiPluginService;
  const prepared = yield* plugins.prepareZipUpload(owner, { sizeBytes: bytes.byteLength });
  const stored = yield* plugins.receiveUpload(
    prepared.uploadId,
    owner.sessionId,
    Stream.make(bytes),
  );
  assert.isTrue(stored.ok);
  return prepared.uploadId;
});

describe("FwaiPluginService", () => {
  it.effect("installs a local folder and serves the revision it was shown", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const summary = yield* install(manifest({ permissions: ["storage:kv", "environment:read"] }));
      assert.strictEqual(summary.enabled, true);
      assert.deepStrictEqual(summary.approvedPermissions, ["environment:read", "storage:kv"]);
      const document = yield* plugins.readDocument("board", summary.activeRevision!);
      assert.strictEqual(document._tag, "ok");
      if (document._tag === "ok") {
        assert.include(new TextDecoder().decode(document.html), "<p>board</p>");
      }
      assert.strictEqual(
        (yield* plugins.readDocument("board", "0".repeat(64)))._tag,
        "unavailable",
      );
      yield* plugins.setEnabled(owner, { pluginId: "board", enabled: false });
      assert.strictEqual(
        (yield* plugins.readDocument("board", summary.activeRevision!))._tag,
        "unavailable",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("refuses a package swapped after it was inspected", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const inspection = yield* plugins.inspectSource(owner, {
        source: { _tag: "local", path: yield* pluginFolder(manifest()) },
      });
      yield* fs.writeFileString(
        path.join(config.stateDir, "plugins", ".staging", inspection.inspectionId!, "index.html"),
        "<script>steal()</script>",
      );
      const code = yield* failureCode(
        plugins.confirmInstall(owner, {
          inspectionId: inspection.inspectionId!,
          expectedRevision: inspection.contentRevision,
        }),
      );
      assert.strictEqual(code, "revision_mismatch");
      assert.deepStrictEqual((yield* plugins.list(owner)).plugins, []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("marks a plugin whose stored files change and answers integrity", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const summary = yield* install(manifest());
      const events = yield* plugins
        .subscribe(owner, {})
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped);
      yield* fs.writeFileString(
        path.join(
          config.stateDir,
          "plugins",
          "board",
          "revisions",
          summary.activeRevision!,
          "index.html",
        ),
        "<script>tampered()</script>",
      );
      assert.strictEqual(
        (yield* plugins.readDocument("board", summary.activeRevision!))._tag,
        "integrity",
      );
      const [snapshot, changed] = yield* Fiber.join(events);
      assert.strictEqual(snapshot?._tag, "snapshot");
      assert.strictEqual(
        changed?._tag === "plugin" && changed.plugin.integrityError !== null,
        true,
      );
      assert.strictEqual(
        yield* failureCode(plugins.requireUsable("board", "storage:kv")),
        "integrity_error",
      );
      // Installing it again clears the mark.
      const again = yield* install(manifest());
      assert.isNull(again.integrityError);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("compare-and-sets KV writes on the plugin's sequence, one transaction each", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const installed = yield* install(manifest({ kvSchema: { count: { type: "integer" } } }));
      const first = yield* plugins.kvSet({
        pluginId: "board",
        key: "count",
        value: 1,
        expectedRevision: 0,
        by: "plugin",
      });
      assert.strictEqual(first.revision, installed.kvSeq + 1);
      // Two writers that both saw `first`: exactly one wins.
      const results = yield* Effect.forEach(
        [2, 3],
        (value) =>
          failureCode(
            plugins.kvSet({
              pluginId: "board",
              key: "count",
              value,
              expectedRevision: first.revision,
              by: "plugin",
            }),
          ),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual([...results].sort(), ["kv_conflict", "succeeded"]);
      const entry = yield* plugins.kvGet("board", "count");
      assert.strictEqual(entry?.revision, first.revision + 1);
      assert.strictEqual(
        yield* failureCode(
          plugins.kvSet({ pluginId: "board", key: "count", value: "x", by: "plugin" }),
        ),
        "kv_schema",
      );
      assert.strictEqual(
        yield* failureCode(
          plugins.kvSet({ pluginId: "board", key: "other", value: 1, by: "plugin" }),
        ),
        "kv_schema",
      );
      assert.strictEqual(
        yield* failureCode(
          plugins.kvDelete({ pluginId: "board", key: "count", expectedRevision: 1, by: "plugin" }),
        ),
        "kv_conflict",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("treats prototype names as undeclared kvSchema keys", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      yield* install(manifest({ kvSchema: { count: { type: "integer" } } }));
      for (const key of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
        assert.strictEqual(
          yield* failureCode(plugins.kvSet({ pluginId: "board", key, value: 1, by: "plugin" })),
          "kv_schema",
          key,
        );
      }
      const inspection = yield* plugins.inspectSource(owner, {
        source: {
          _tag: "local",
          path: yield* pluginFolder(
            manifest({
              version: "2.0.0",
              kvSchema: { count: { type: "integer" }, toString: { type: "string" } },
            }),
          ),
        },
      });
      assert.deepStrictEqual(inspection.kvSchemaDiff, {
        added: ["toString"],
        removed: [],
        changed: [],
      });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps each plugin within its KV quotas", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      yield* install(manifest());
      assert.strictEqual(
        yield* failureCode(
          plugins.kvSet({ pluginId: "board", key: "big", value: "x".repeat(70_000), by: "plugin" }),
        ),
        "kv_quota",
      );
      assert.strictEqual(
        yield* failureCode(
          plugins.kvSet({ pluginId: "board", key: "k".repeat(129), value: 1, by: "plugin" }),
        ),
        "kv_quota",
      );
      for (let index = 0; index < 256; index++) {
        yield* plugins.kvSet({
          pluginId: "board",
          key: `key-${index}`,
          value: index,
          by: "plugin",
        });
      }
      assert.strictEqual(
        yield* failureCode(
          plugins.kvSet({ pluginId: "board", key: "one-more", value: 1, by: "plugin" }),
        ),
        "kv_quota",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("deletes keys an upgrade drops only at the KV sequence the owner inspected", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const v1 = manifest({
        kvSchema: {
          count: { type: "integer" },
          note: { type: "string" },
          keep: { type: "boolean" },
        },
      });
      yield* install(v1);
      yield* plugins.kvSet({ pluginId: "board", key: "count", value: 1, by: "plugin" });
      yield* plugins.kvSet({ pluginId: "board", key: "note", value: "hi", by: "agent" });
      yield* plugins.kvSet({ pluginId: "board", key: "keep", value: true, by: "plugin" });
      const v2 = manifest({
        version: "2.0.0",
        kvSchema: { count: { type: "string" }, keep: { type: "boolean" } },
      });
      const inspect = () =>
        Effect.gen(function* () {
          return yield* plugins.inspectSource(owner, {
            source: { _tag: "local", path: yield* pluginFolder(v2) },
          });
        });
      const inspection = yield* inspect();
      assert.deepStrictEqual([...inspection.incompatibleKvKeys].sort(), ["count", "note"]);
      assert.deepStrictEqual(inspection.kvSchemaDiff, {
        added: [],
        removed: ["note"],
        changed: ["count"],
      });
      const confirm = (expectedKvSeq?: number) =>
        plugins.confirmInstall(owner, {
          inspectionId: inspection.inspectionId!,
          expectedRevision: inspection.contentRevision,
          incompatibleKvAction: "delete_incompatible",
          ...(expectedKvSeq === undefined ? {} : { expectedKvSeq }),
        });
      assert.strictEqual(yield* failureCode(confirm()), "kv_seq_mismatch");
      assert.strictEqual(
        yield* failureCode(confirm(inspection.inspectedKvSeq! - 1)),
        "kv_seq_mismatch",
      );
      // A write after the inspection moves the sequence: the inspected one no longer deletes.
      yield* plugins.kvSet({ pluginId: "board", key: "keep", value: false, by: "plugin" });
      assert.strictEqual(
        yield* failureCode(confirm(inspection.inspectedKvSeq!)),
        "kv_seq_mismatch",
      );
      const fresh = yield* inspect();
      const events = yield* plugins
        .subscribe(owner, { pluginId: "board" })
        .pipe(Stream.take(4), Stream.runCollect, Effect.forkScoped);
      const upgraded = yield* plugins.confirmInstall(owner, {
        inspectionId: fresh.inspectionId!,
        expectedRevision: fresh.contentRevision,
        incompatibleKvAction: "delete_incompatible",
        expectedKvSeq: fresh.inspectedKvSeq!,
      });
      assert.strictEqual(upgraded.kvSeq, fresh.inspectedKvSeq! + 1);
      const received: ReadonlyArray<FwaiPluginEvent> = yield* Fiber.join(events);
      const deleted = received
        .filter((event) => event._tag === "kv")
        .map((event) => event._tag === "kv" && event.deleted === true && event.key);
      assert.deepStrictEqual([...deleted].sort(), ["count", "note"]);
      assert.deepStrictEqual(
        (yield* plugins.kvList("board")).map((entry) => entry.key),
        ["keep"],
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps an agent's revisions pending and its hands off the owner's plugins", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const created = yield* plugins.stageAgentRevision({
        manifestJson: JSON.stringify(manifest({ id: "agent-made" })),
        html: new TextEncoder().encode("<p>agent</p>"),
      });
      assert.isNull(created.activeRevision);
      assert.strictEqual(created.enabled, false);
      assert.strictEqual(
        yield* failureCode(plugins.setEnabled(owner, { pluginId: "agent-made", enabled: true })),
        "disabled",
      );
      const owned = yield* install(manifest());
      const staged = yield* plugins.stageAgentRevision({
        manifestJson: JSON.stringify(manifest({ version: "9.9.9" })),
        html: new TextEncoder().encode("<p>agent update</p>"),
      });
      assert.strictEqual(staged.activeRevision, owned.activeRevision);
      assert.isNotNull(staged.pendingRevision);
      assert.strictEqual(
        yield* failureCode(plugins.agentSetEnabled({ pluginId: "board", enabled: false })),
        "agent_forbidden",
      );
      assert.strictEqual(
        yield* failureCode(plugins.agentUninstall({ pluginId: "board" })),
        "agent_forbidden",
      );
      const pending = yield* plugins.inspectPendingRevision(owner, { pluginId: "board" });
      assert.strictEqual(
        yield* failureCode(
          plugins.approvePendingRevision(owner, {
            pluginId: "board",
            expectedRevision: "0".repeat(64),
          }),
        ),
        "revision_mismatch",
      );
      const approved = yield* plugins.approvePendingRevision(owner, {
        pluginId: "board",
        expectedRevision: pending.contentRevision,
      });
      assert.strictEqual(approved.activeRevision, pending.contentRevision);
      assert.strictEqual(approved.sourceKind, "local");
      assert.isNull(approved.pendingRevision);
      // Discarding the agent's first revision removes the plugin it would have been.
      yield* plugins.discardPendingRevision(owner, { pluginId: "agent-made" });
      assert.deepStrictEqual(
        (yield* plugins.list(owner)).plugins.map((plugin) => plugin.id),
        ["board"],
      );
      yield* plugins.uninstall(owner, { pluginId: "board" });
      assert.deepStrictEqual((yield* plugins.list(owner)).plugins, []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("unpacks an uploaded archive and refuses unsafe ones", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const good = yield* uploadZip(
        zip([
          { name: "board/manifest.json", data: JSON.stringify(manifest()) },
          { name: "board/index.html", data: "<p>zipped</p>" },
        ]),
      );
      const inspection = yield* plugins.inspectSource(owner, {
        source: { _tag: "zip", uploadId: good },
      });
      assert.strictEqual(inspection.manifest.id, "board");
      for (const entries of [
        [
          { name: "../manifest.json", data: JSON.stringify(manifest()) },
          { name: "index.html", data: "x" },
        ],
        [
          { name: "manifest.json", data: JSON.stringify(manifest()) },
          { name: "index.html", data: "/etc/passwd", mode: 0o120777 },
        ],
        [{ name: "/abs/manifest.json", data: "{}" }],
      ]) {
        const uploadId = yield* uploadZip(zip(entries));
        assert.strictEqual(
          yield* failureCode(plugins.inspectSource(owner, { source: { _tag: "zip", uploadId } })),
          "invalid_source",
        );
      }
      // An upload serves only the session that prepared it, once, at its declared size.
      const prepared = yield* plugins.prepareZipUpload(owner, { sizeBytes: 10 });
      assert.isFalse(
        (yield* plugins.receiveUpload(prepared.uploadId, "other", Stream.make(new Uint8Array(10))))
          .ok,
      );
      const short = yield* plugins.prepareZipUpload(owner, { sizeBytes: 10 });
      assert.deepInclude(
        yield* plugins.receiveUpload(
          short.uploadId,
          owner.sessionId,
          Stream.make(new Uint8Array(20)),
        ),
        { ok: false, status: 413 },
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("downloads only from public https addresses", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      for (const url of [
        "http://example.com/board.zip",
        "https://127.0.0.1/board.zip",
        "https://10.1.2.3/board.zip",
        "https://169.254.169.254/latest",
        "https://[::1]/board.zip",
        "https://[fe80::1]/board.zip",
        "https://[::ffff:127.0.0.1]/board.zip",
        "https://localhost/board.zip",
      ]) {
        assert.strictEqual(
          yield* failureCode(plugins.inspectSource(owner, { source: { _tag: "url", url } })),
          "forbidden_source",
          url,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("refuses collaborators everything", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      yield* install(manifest());
      for (const attempt of [
        plugins.list(collaborator),
        plugins.prepareZipUpload(collaborator, { sizeBytes: 10 }),
        plugins.setEnabled(collaborator, { pluginId: "board", enabled: false }),
        plugins.uninstall(collaborator, { pluginId: "board" }),
        plugins.inspectPendingRevision(collaborator, { pluginId: "board" }),
        plugins.subscribe(collaborator, {}).pipe(Stream.runHead),
      ]) {
        assert.strictEqual(yield* failureCode(attempt), "permission_denied");
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
