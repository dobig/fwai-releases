// fwai: Labs → Plugins (`fwaiPluginsEnabled`). Off by default; while off the plugin system acts as
// absent on the server, one subscription follows the switch with fresh snapshots, and turning it
// back on finds every plugin, its data, its own switch and its pending revision as they were.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiPluginEvent,
  type FwaiPluginManifest,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { FwaiPluginBridgeService, layer as bridgeLayer } from "./FwaiPluginBridgeService.ts";
import { FwaiPluginService, layer as pluginsLayer } from "./FwaiPluginService.ts";
import { FwaiPluginThreads } from "./FwaiPluginThreads.ts";

const owner = { sessionId: AuthSessionId.make("session-owner") };
const unused = () => Effect.die("unused");

const layer = bridgeLayer.pipe(
  Layer.provideMerge(pluginsLayer),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(
        TextGeneration.TextGeneration,
        TextGeneration.TextGeneration.of({
          generateCommitMessage: unused,
          generatePrContent: unused,
          generateBranchName: unused,
          generateThreadTitle: unused,
          generateReviewGuide: unused,
          generateTranscriptionPostProcessing: unused,
          generateUntrustedText: unused,
        }),
      ),
      Layer.succeed(
        FwaiPluginThreads,
        FwaiPluginThreads.of({
          list: unused,
          messages: unused,
          create: unused,
          send: unused,
        }),
      ),
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-846")),
          getDescriptor: Effect.succeed({ environmentId: EnvironmentId.make("env-846") } as never),
        }),
      ),
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      SqlitePersistence.layerMemory,
      SecureRandom.layerWebCrypto,
      ServerConfig.layerTest(process.cwd(), { prefix: "fwai-plugins-switch-" }).pipe(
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
  permissions: ["storage:kv", "model:generate"],
  ...overrides,
});

const turn = (fwaiPluginsEnabled: boolean) =>
  Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
    settings.updateSettings({ fwaiPluginsEnabled }),
  );

const failureCode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) =>
      Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
        ? (exit.cause.reasons[0].error as { readonly code?: string }).code
        : "succeeded",
    ),
  );

const install = Effect.fn("test.install")(function* (value: FwaiPluginManifest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-plugin-src-" });
  yield* fs.writeFileString(path.join(directory, "manifest.json"), JSON.stringify(value));
  yield* fs.writeFileString(path.join(directory, "index.html"), "<!doctype html><p>board</p>");
  const plugins = yield* FwaiPluginService;
  const inspection = yield* plugins.inspectSource(owner, {
    source: { _tag: "local", path: directory },
  });
  return yield* plugins.confirmInstall(owner, {
    inspectionId: inspection.inspectionId!,
    expectedRevision: inspection.contentRevision,
  });
});

/** Turned on: `board` with a value and a revision waiting, and `notes` turned off by its owner. */
const populate = Effect.gen(function* () {
  const plugins = yield* FwaiPluginService;
  yield* turn(true);
  const board = yield* install(manifest());
  yield* plugins.kvSet({ pluginId: "board", key: "count", value: 3, by: "plugin" });
  yield* plugins.stageAgentRevision({
    manifestJson: JSON.stringify(manifest({ version: "2.0.0" })),
    html: new TextEncoder().encode("<!doctype html><p>board v2</p>"),
  });
  yield* install(manifest({ id: "notes", name: "Notes" }));
  yield* plugins.setEnabled(owner, { pluginId: "notes", enabled: false });
  const upload = yield* plugins.prepareZipUpload(owner, { sizeBytes: 4 });
  return { board, upload, before: (yield* plugins.list(owner)).plugins };
});

describe("Labs → Plugins", () => {
  it.effect("is off by default, and while off the plugin system acts as absent", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const plugins = yield* FwaiPluginService;
      const bridge = yield* FwaiPluginBridgeService;
      assert.isFalse((yield* settings.getSettings).fwaiPluginsEnabled);
      assert.deepStrictEqual(yield* plugins.list(owner), { plugins: [] });

      const { board, upload } = yield* populate;
      yield* turn(false);

      assert.deepStrictEqual(yield* plugins.list(owner), { plugins: [] });
      const head = yield* plugins.subscribe(owner, { pluginId: "board" }).pipe(Stream.runHead);
      assert.deepStrictEqual(Option.getOrUndefined(head), { _tag: "snapshot", plugins: [] });
      assert.strictEqual(
        (yield* plugins.readDocument("board", board.activeRevision!))._tag,
        "unavailable",
      );
      assert.deepStrictEqual(
        yield* plugins.receiveUpload(
          upload.uploadId,
          owner.sessionId,
          Stream.make(new Uint8Array(4)),
        ),
        { ok: false, status: 404, detail: "Not Found" },
      );
      for (const attempt of [
        plugins.prepareZipUpload(owner, { sizeBytes: 4 }),
        plugins.inspectSource(owner, { source: { _tag: "local", path: "/nowhere" } }),
        plugins.confirmInstall(owner, { inspectionId: "gone", expectedRevision: "x" }),
        plugins.inspectPendingRevision(owner, { pluginId: "board" }),
        plugins.approvePendingRevision(owner, { pluginId: "board", expectedRevision: "x" }),
        plugins.discardPendingRevision(owner, { pluginId: "board" }),
        plugins.setEnabled(owner, { pluginId: "notes", enabled: true }),
        plugins.uninstall(owner, { pluginId: "board" }),
        plugins.stageAgentRevision({
          manifestJson: JSON.stringify(manifest()),
          html: new Uint8Array(),
        }),
        plugins.agentList,
        plugins.agentSetEnabled({ pluginId: "board", enabled: false }),
        plugins.agentUninstall({ pluginId: "board" }),
        plugins.requireUsable("board", "storage:kv"),
        plugins.kvGet("board", "count"),
        plugins.kvList("board"),
        plugins.kvSet({ pluginId: "board", key: "count", value: 4, by: "agent" }),
        plugins.kvDelete({ pluginId: "board", key: "count", by: "agent" }),
        bridge.read(owner, { pluginId: "board", op: { _tag: "storage.get", key: "count" } }),
        bridge.write(owner, {
          pluginId: "board",
          op: { _tag: "storage.set", key: "count", value: 5 },
        }),
        bridge.generate(owner, { pluginId: "board", prompt: "hi" }),
      ]) {
        assert.strictEqual(yield* failureCode(attempt), "disabled");
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("one subscription follows the switch, and turning it on restores everything", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const { before } = yield* populate;
      yield* turn(false);

      const received = yield* Queue.unbounded<FwaiPluginEvent>();
      yield* plugins.subscribe(owner, { pluginId: "board" }).pipe(
        Stream.runForEach((event) => Queue.offer(received, event)),
        Effect.forkScoped,
      );
      assert.deepStrictEqual(yield* Queue.take(received), { _tag: "snapshot", plugins: [] });

      yield* turn(true);
      const restored = yield* Queue.take(received);
      assert.strictEqual(restored._tag, "snapshot");
      if (restored._tag !== "snapshot") return;
      assert.deepStrictEqual(restored.plugins, before);
      assert.deepStrictEqual(
        restored.kv?.map((entry) => [entry.key, entry.value]),
        [["count", 3]],
      );
      const board = restored.plugins.find((plugin) => plugin.id === "board");
      assert.isNotNull(board?.pendingRevision);
      assert.isFalse(restored.plugins.find((plugin) => plugin.id === "notes")?.enabled);

      // A change while on reaches the same subscription; one while off is never made.
      yield* plugins.kvSet({ pluginId: "board", key: "count", value: 4, by: "plugin" });
      const kv = yield* Queue.take(received);
      assert.strictEqual(kv._tag === "kv" && kv.key, "count");

      yield* turn(false);
      assert.deepStrictEqual(yield* Queue.take(received), { _tag: "snapshot", plugins: [] });
      // Other settings changes send nothing.
      yield* Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
        settings.updateSettings({ fwaiLocalExecEnabled: false }),
      );
      yield* turn(true);
      const again = yield* Queue.take(received);
      assert.strictEqual(again._tag, "snapshot");
      assert.deepStrictEqual(
        again._tag === "snapshot" ? again.kv?.map((entry) => entry.value) : null,
        [4],
      );
      assert.deepStrictEqual(
        yield* plugins.kvGet("board", "count").pipe(Effect.map((entry) => entry?.value)),
        4,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
