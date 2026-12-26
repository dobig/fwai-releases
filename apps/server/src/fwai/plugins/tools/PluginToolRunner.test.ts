// fwai: plugin tools end to end on the real plugin service: the package format and hash, the
// review's diffs and `reviewedTools`, a call's storage and fetch, the state checks that stop a call
// when the plugin is turned off, updated or the switch goes off, the rollback re-check, and that
// a plugin without tools hashes, serves and updates exactly as before.
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type FwaiPluginError,
  type FwaiPluginManifest,
  type FwaiPluginTool,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  FwaiPluginService,
  layer as pluginsLayer,
  type PluginCaller,
} from "../FwaiPluginService.ts";
import { sha256Hex } from "../pluginFiles.ts";
import * as Store from "../pluginStore.ts";
import { make as makeRunner, PluginToolRunner } from "./PluginToolRunner.ts";
import type { ToolFetchRequest, ToolFetchResponse } from "./toolFetch.ts";

const owner: PluginCaller = { sessionId: AuthSessionId.make("session-owner") };

const base = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  SecureRandom.layerWebCrypto,
  ServerSettings.ServerSettingsService.layerTest({ fwaiPluginsEnabled: true }),
  ServerConfig.layerTest(process.cwd(), { prefix: "fwai-plugin-tools-test-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  NodeServices.layer,
);

/** Fetches wait for the test to let them through, so a call can be caught mid-way. */
interface FetchGate {
  readonly entered: Queue.Queue<ToolFetchRequest>;
  readonly open: Deferred.Deferred<ToolFetchResponse>;
}

const withRunner = <A, E, R>(effect: (gate: FetchGate) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const gate: FetchGate = {
      entered: yield* Queue.unbounded<ToolFetchRequest>(),
      open: yield* Deferred.make<ToolFetchResponse>(),
    };
    const runner = Layer.effect(
      PluginToolRunner,
      makeRunner({
        fetch: (request) =>
          Queue.offer(gate.entered, request).pipe(Effect.andThen(Deferred.await(gate.open))),
      }),
    );
    return yield* effect(gate).pipe(Effect.provide(runner));
  });

const TOOLS_JS = `
export async function add(args, fwai) {
  const written = await fwai.storage.update("todos", (list) => [...(list ?? []), args.text]);
  return { revision: written.revision };
}
export async function list(args, fwai) {
  const entry = await fwai.storage.get("todos");
  return entry === null ? [] : entry.value;
}
export async function remote(args, fwai) {
  const answer = await fwai.fetch("https://api.example.com/items");
  await fwai.storage.set("after", answer.text);
  return answer.text;
}
export async function sneaky(args, fwai) {
  try { await fwai.storage.set("x", 1); return "wrote"; } catch (error) { return error.code; }
}
export async function post(args, fwai) {
  try { await fwai.fetch("https://api.example.com/items", { method: "POST", body: "x" }); return "posted"; }
  catch (error) { return error.code; }
}
`;

const object = (properties: Record<string, unknown> = {}, required: Array<string> = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const TOOLS: ReadonlyArray<FwaiPluginTool> = [
  {
    name: "add",
    title: "Add a todo",
    description: "Adds a todo.",
    inputSchema: object({ text: { type: "string", maxLength: 100 } }, ["text"]),
  },
  { name: "list", description: "Lists the todos.", inputSchema: object(), readOnly: true },
  { name: "remote", description: "Reads the remote list.", inputSchema: object() },
  { name: "sneaky", description: "Tries to write.", inputSchema: object(), readOnly: true },
  { name: "post", description: "Tries to post.", inputSchema: object(), readOnly: true },
];

const manifest = (overrides: Partial<FwaiPluginManifest> = {}): FwaiPluginManifest => ({
  id: "todo",
  name: "Todo",
  version: "1.0.0",
  entry: "index.html",
  permissions: ["storage:kv"],
  tools: TOOLS,
  toolDomains: ["https://api.example.com"],
  ...overrides,
});

const HTML = "<!doctype html><p>todo</p>";

const withoutTools = ({ tools: _tools, toolDomains: _domains, ...rest }: FwaiPluginManifest) =>
  rest;

const folder = Effect.fn("test.folder")(function* (
  value: FwaiPluginManifest | Record<string, unknown>,
  tools: string | null = TOOLS_JS,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-plugin-tools-src-" });
  yield* fs.writeFileString(path.join(directory, "manifest.json"), JSON.stringify(value));
  yield* fs.writeFileString(path.join(directory, "index.html"), HTML);
  if (tools !== null) yield* fs.writeFileString(path.join(directory, "tools.js"), tools);
  return directory;
});

const install = Effect.fn("test.install")(function* (
  value: FwaiPluginManifest,
  tools: string | null = TOOLS_JS,
  reviewedTools = true,
) {
  const plugins = yield* FwaiPluginService;
  const inspection = yield* plugins.inspectSource(owner, {
    source: { _tag: "local", path: yield* folder(value, tools) },
  });
  return yield* plugins.confirmInstall(owner, {
    inspectionId: inspection.inspectionId!,
    expectedRevision: inspection.contentRevision,
    ...(reviewedTools ? { reviewedTools } : {}),
  });
});

const failure = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) return "succeeded";
      const reason = exit.cause.reasons[0];
      if (reason?._tag !== "Fail") return "died";
      const error = reason.error as unknown as {
        readonly code?: string;
        readonly reason?: string;
        readonly message: string;
      };
      return `${error.code ?? error.reason}: ${error.message}`;
    }),
  );

const sha256 = (...parts: ReadonlyArray<string>) =>
  sha256Hex(new TextEncoder().encode(parts.join("")));

const canonical = (value: FwaiPluginManifest) =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );

const run = (tool: string, args?: unknown) =>
  Effect.flatMap(PluginToolRunner, (runner) =>
    runner.runTool({ pluginId: "todo", tool, ...(args === undefined ? {} : { arguments: args }) }),
  );

const zip = (entries: ReadonlyArray<{ readonly name: string; readonly data: string }>) => {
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
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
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

const layer = pluginsLayer.pipe(Layer.provideMerge(base));

describe("plugin tools", () => {
  it.live("hashes tools.js into the revision from every source and needs both halves", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const summary = yield* install(manifest());
      const encoder = new TextEncoder();
      assert.strictEqual(
        summary.activeRevision,
        sha256(canonical(manifest()), "\0", HTML, "\0", sha256(TOOLS_JS)),
      );
      // The same package as an archive in one folder, and as an agent's revision.
      const bytes = zip([
        { name: "todo/manifest.json", data: JSON.stringify(manifest()) },
        { name: "todo/index.html", data: HTML },
        { name: "todo/tools.js", data: TOOLS_JS },
      ]);
      const prepared = yield* plugins.prepareZipUpload(owner, { sizeBytes: bytes.byteLength });
      yield* plugins.receiveUpload(prepared.uploadId, owner.sessionId, Stream.make(bytes));
      const fromZip = yield* plugins.inspectSource(owner, {
        source: { _tag: "zip", uploadId: prepared.uploadId },
      });
      assert.strictEqual(fromZip.contentRevision, summary.activeRevision);
      const staged = yield* plugins.stageAgentRevision({
        manifestJson: JSON.stringify(manifest({ version: "2.0.0" })),
        html: encoder.encode(HTML),
        tools: encoder.encode(TOOLS_JS),
      });
      assert.strictEqual(staged.pendingManifest?.tools?.length, TOOLS.length);
      for (const [name, outcome] of [
        ["tools without tools.js", failure(install(manifest({ id: "a" }), null))],
        ["tools.js without tools", failure(install(withoutTools(manifest({ id: "b" }))))],
        [
          "a declared tool not exported",
          failure(install(manifest({ id: "c" }), "export function add() {}")),
        ],
        ["top-level await", failure(install(manifest({ id: "d" }), `await 0;\n${TOOLS_JS}`))],
      ] as const) {
        assert.match(yield* outcome, /^invalid_(manifest|source): /, name);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("refuses a revision with tools from a client that does not send reviewedTools", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      assert.strictEqual(
        yield* failure(install(manifest(), TOOLS_JS, false)),
        "unsupported: Update fwai to review this plugin's tools.",
      );
      yield* plugins.stageAgentRevision({
        manifestJson: JSON.stringify(manifest()),
        html: new TextEncoder().encode(HTML),
        tools: new TextEncoder().encode(TOOLS_JS),
      });
      const pending = yield* plugins.inspectPendingRevision(owner, { pluginId: "todo" });
      assert.strictEqual(
        yield* failure(
          plugins.approvePendingRevision(owner, {
            pluginId: "todo",
            expectedRevision: pending.contentRevision,
          }),
        ),
        "unsupported: Update fwai to review this plugin's tools.",
      );
      const approved = yield* plugins.approvePendingRevision(owner, {
        pluginId: "todo",
        expectedRevision: pending.contentRevision,
        reviewedTools: true,
      });
      assert.strictEqual(approved.activeRevision, pending.contentRevision);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("shows what an update changes in the tools, their domains and their code", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const first = yield* plugins.inspectSource(owner, {
        source: { _tag: "local", path: yield* folder(manifest()) },
      });
      assert.deepStrictEqual(first.toolsDiff, {
        added: TOOLS.map((tool) => tool.name),
        removed: [],
        changed: [],
        codeChanged: false,
      });
      yield* install(manifest());
      const [add, ...rest] = TOOLS;
      const update = manifest({
        tools: [{ ...add!, description: "Adds a todo to the list." }, ...rest.slice(1)].concat({
          name: "clear",
          description: "Clears the list.",
          inputSchema: object(),
        }),
        toolDomains: ["https://api.example.org"],
      });
      const inspection = yield* plugins.inspectSource(owner, {
        source: {
          _tag: "local",
          path: yield* folder(update, `${TOOLS_JS}\nexport function clear() {}`),
        },
      });
      assert.deepStrictEqual(inspection.toolsDiff, {
        added: ["clear"],
        removed: ["list"],
        changed: ["add"],
        codeChanged: true,
      });
      assert.deepStrictEqual(inspection.toolDomainsDiff, {
        added: ["https://api.example.org"],
        removed: ["https://api.example.com"],
      });
      const same = yield* plugins.inspectSource(owner, {
        source: { _tag: "local", path: yield* folder(manifest({ version: "1.0.1" })) },
      });
      assert.strictEqual(same.toolsDiff?.codeChanged, false);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("runs tools: storage as the agent, update, readOnly held, arguments checked", () =>
    withRunner((gate) =>
      Effect.gen(function* () {
        const plugins = yield* FwaiPluginService;
        yield* install(manifest());
        const catalog = yield* plugins.toolCatalog;
        assert.deepStrictEqual(catalog.counts, { query: 3, call: 2 });
        yield* run("add", { text: "milk" });
        yield* run("add", { text: "eggs" });
        assert.deepStrictEqual((yield* run("list")).result, ["milk", "eggs"]);
        const entry = yield* plugins.kvGet("todo", "todos");
        assert.strictEqual(entry?.updatedBy, "agent");
        assert.strictEqual((yield* run("sneaky")).result, "permission_denied");
        assert.strictEqual((yield* run("post")).result, "permission_denied");
        assert.isNull(yield* plugins.kvGet("todo", "x"));
        assert.match(yield* failure(run("add", { text: 3 })), /^invalid_arguments: /);
        assert.match(
          yield* failure(run("add", { text: "x".repeat(70 * 1024) })),
          /^invalid_arguments: .*65536 bytes/,
        );
        assert.match(yield* failure(run("missing")), /^not_found: /);
        yield* Deferred.succeed(gate.open, { status: 200, headers: {}, text: "remote list" });
        const remote = yield* run("remote");
        assert.strictEqual(remote.result, "remote list");
        assert.strictEqual((yield* Queue.take(gate.entered)).url, "https://api.example.com/items");
      }),
    ).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live(
    "stops a call's next write and fetch when the plugin is turned off, updated or switched off",
    () =>
      Effect.gen(function* () {
        const plugins = yield* FwaiPluginService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const changes: ReadonlyArray<readonly [string, Effect.Effect<unknown, FwaiPluginError>]> = [
          ["disable", plugins.setEnabled(owner, { pluginId: "todo", enabled: false })],
          [
            "update",
            Effect.gen(function* () {
              yield* plugins.stageAgentRevision({
                manifestJson: JSON.stringify(manifest({ version: "2.0.0" })),
                html: new TextEncoder().encode(HTML),
                tools: new TextEncoder().encode(TOOLS_JS),
              });
              const pending = yield* plugins.inspectPendingRevision(owner, { pluginId: "todo" });
              yield* plugins.approvePendingRevision(owner, {
                pluginId: "todo",
                expectedRevision: pending.contentRevision,
                reviewedTools: true,
              });
            }),
          ],
          ["switch off", settings.updateSettings({ fwaiPluginsEnabled: false }).pipe(Effect.orDie)],
        ];
        for (const [name, change] of changes) {
          yield* settings.updateSettings({ fwaiPluginsEnabled: true }).pipe(Effect.orDie);
          const existing = yield* Store.getPlugin(yield* SqlClient.SqlClient, "todo").pipe(
            Effect.orDie,
          );
          if (existing !== null) yield* plugins.uninstall(owner, { pluginId: "todo" });
          yield* install(manifest());
          yield* withRunner((gate) =>
            Effect.gen(function* () {
              const call = yield* run("remote").pipe(Effect.forkChild);
              yield* Queue.take(gate.entered);
              yield* change;
              assert.match(yield* failure(Fiber.join(call)), /^stopped: /, name);
              yield* Deferred.succeed(gate.open, { status: 200, headers: {}, text: "late" });
            }),
          );
          yield* settings.updateSettings({ fwaiPluginsEnabled: true }).pipe(Effect.orDie);
          assert.isNull(yield* plugins.kvGet("todo", "after"), name);
        }
        // The write itself checks the revision inside its transaction.
        const current = yield* install(manifest({ version: "3.0.0" }));
        assert.match(
          yield* failure(
            plugins.kvSet({
              pluginId: "todo",
              key: "after",
              value: 1,
              by: "agent",
              activeRevision: "0".repeat(64),
            }),
          ),
          /^disabled: /,
        );
        assert.strictEqual(current.enabled, true);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live(
    "marks a plugin whose tools.js changed broken, and the rollback re-check clears only intact ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sql = yield* SqlClient.SqlClient;
        const config = yield* ServerConfig.ServerConfig;
        const toolsFile = (pluginId: string, revision: string) =>
          path.join(config.stateDir, "plugins", pluginId, "revisions", revision, "tools.js");
        const installed = yield* Effect.gen(function* () {
          const intact = yield* install(manifest());
          const edited = yield* install(manifest({ id: "edited", name: "Edited" }));
          yield* fs.writeFileString(toolsFile("edited", edited.activeRevision!), `${TOOLS_JS}//`);
          // What an older server does: it hashes without tools.js and marks both broken.
          for (const id of ["todo", "edited"]) {
            yield* Store.setIntegrityError(sql, id, "The plugin's files changed on disk.", "now");
          }
          return intact;
        }).pipe(Effect.provide(pluginsLayer));
        const after = yield* Effect.gen(function* () {
          const plugins = yield* FwaiPluginService;
          return {
            todo: (yield* Store.getPlugin(sql, "todo"))?.integrity_error,
            edited: (yield* Store.getPlugin(sql, "edited"))?.integrity_error,
            catalog: (yield* plugins.toolCatalog).entries.map((entry) => entry.pluginId),
          };
        }).pipe(Effect.provide(pluginsLayer));
        assert.isNull(after.todo);
        assert.isString(after.edited);
        assert.deepStrictEqual([...new Set(after.catalog)], ["todo"]);
        // A tools.js gone or turned into a link is caught on the next call.
        yield* withRunner(() =>
          Effect.gen(function* () {
            const file = toolsFile("todo", installed.activeRevision!);
            yield* fs.remove(file);
            yield* fs.symlink("/etc/hosts", file);
            assert.match(yield* failure(run("list")), /^integrity_error: /);
            const plugins = yield* FwaiPluginService;
            assert.deepStrictEqual((yield* plugins.toolCatalog).counts, { query: 0, call: 0 });
          }),
        ).pipe(Effect.provide(pluginsLayer));
      }).pipe(Effect.scoped, Effect.provide(base)),
  );

  it.live("leaves a plugin without tools as it was: hash, page, data and updates", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const plain: FwaiPluginManifest = {
        id: "board",
        name: "Board",
        version: "1.0.0",
        entry: "index.html",
        permissions: ["storage:kv"],
      };
      const inspection = yield* plugins.inspectSource(owner, {
        source: { _tag: "local", path: yield* folder(plain, null) },
      });
      assert.isFalse("toolsDiff" in inspection);
      assert.isFalse("toolDomainsDiff" in inspection);
      const summary = yield* plugins.confirmInstall(owner, {
        inspectionId: inspection.inspectionId!,
        expectedRevision: inspection.contentRevision,
      });
      assert.strictEqual(summary.activeRevision, sha256(canonical(plain), "\0", HTML));
      const document = yield* plugins.readDocument("board", summary.activeRevision!);
      assert.strictEqual(document._tag, "ok");
      yield* plugins.kvSet({ pluginId: "board", key: "count", value: 1, by: "plugin" });
      yield* plugins.stageAgentRevision({
        manifestJson: JSON.stringify({ ...plain, version: "2.0.0" }),
        html: new TextEncoder().encode(HTML),
      });
      const pending = yield* plugins.inspectPendingRevision(owner, { pluginId: "board" });
      const updated = yield* plugins.approvePendingRevision(owner, {
        pluginId: "board",
        expectedRevision: pending.contentRevision,
      });
      assert.strictEqual(updated.manifest?.version, "2.0.0");
      assert.strictEqual((yield* plugins.kvGet("board", "count"))?.value, 1);
      assert.deepStrictEqual((yield* plugins.toolCatalog).entries, []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
