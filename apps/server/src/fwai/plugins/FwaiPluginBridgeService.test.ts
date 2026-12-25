// fwai: the plugin bridge — each call needs its granted permission, the environment's info names
// no host path, and text generation runs in a private folder outside the temp folders, checks its
// JSON against the request's schema and stays within its concurrency and rate limits.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiPluginManifest,
  ProviderInstanceId,
} from "@t3tools/contracts";
import type { UntrustedTextGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import {
  FwaiPluginBridgeService,
  layer as bridgeLayer,
  makeModelGate,
  MODEL_LIMITS,
} from "./FwaiPluginBridgeService.ts";
import { FwaiPluginService, layer as pluginsLayer } from "./FwaiPluginService.ts";
import { FwaiPluginThreads } from "./FwaiPluginThreads.ts";

const owner = { sessionId: AuthSessionId.make("session-owner") };
const generated: Array<UntrustedTextGenerationInput> = [];
let reply: Effect.Effect<{ readonly text: string }> = Effect.succeed({ text: "hello" });

const unused = () => Effect.die("unused");
const textGeneration = TextGeneration.TextGeneration.of({
  generateCommitMessage: unused,
  generatePrContent: unused,
  generateBranchName: unused,
  generateThreadTitle: unused,
  generateReviewGuide: unused,
  generateTranscriptionPostProcessing: unused,
  generateUntrustedText: (input) =>
    Effect.sync(() => generated.push(input)).pipe(Effect.andThen(reply)),
});

const layer = bridgeLayer.pipe(
  Layer.provideMerge(pluginsLayer),
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(TextGeneration.TextGeneration, textGeneration),
      Layer.succeed(
        FwaiPluginThreads,
        FwaiPluginThreads.of({
          list: () => Effect.succeed([]),
          messages: () => Effect.succeed([]),
          create: unused,
          send: unused,
        }),
      ),
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-785")),
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("env-785"),
            label: "Studio",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "1.0.0",
          } as never),
        }),
      ),
      ServerSettings.layerTest({
        fwaiPluginsEnabled: true,
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "haiku",
        },
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      SqlitePersistence.layerMemory,
      SecureRandom.layerWebCrypto,
      ServerConfig.layerTest(process.cwd(), { prefix: "fwai-plugin-bridge-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      NodeServices.layer,
    ),
  ),
);

const install = Effect.fn("test.install")(function* (manifest: FwaiPluginManifest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plugins = yield* FwaiPluginService;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-plugin-src-" });
  yield* fs.writeFileString(path.join(directory, "manifest.json"), JSON.stringify(manifest));
  yield* fs.writeFileString(path.join(directory, "index.html"), "<p>x</p>");
  const inspection = yield* plugins.inspectSource(owner, {
    source: { _tag: "local", path: directory },
  });
  return yield* plugins.confirmInstall(owner, {
    inspectionId: inspection.inspectionId!,
    expectedRevision: inspection.contentRevision,
  });
});

const codeOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) =>
      Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
        ? (exit.cause.reasons[0].error as { readonly code?: string }).code
        : "succeeded",
    ),
  );

const base = { id: "board", name: "Board", version: "1", entry: "index.html" } as const;

describe("FwaiPluginBridgeService", () => {
  it.effect("needs the granted permission for each call and names only the environment", () =>
    Effect.gen(function* () {
      const bridge = yield* FwaiPluginBridgeService;
      yield* install({ ...base, permissions: ["environment:read"] });
      const info = yield* bridge.read(owner, {
        pluginId: "board",
        op: { _tag: "environment.getInfo" },
      });
      assert.deepStrictEqual(info, { _tag: "environment.getInfo", id: "env-785", name: "Studio" });
      for (const attempt of [
        Effect.asVoid(bridge.read(owner, { pluginId: "board", op: { _tag: "threads.list" } })),
        Effect.asVoid(bridge.read(owner, { pluginId: "board", op: { _tag: "storage.list" } })),
        Effect.asVoid(
          bridge.write(owner, {
            pluginId: "board",
            op: { _tag: "storage.set", key: "k", value: 1 },
          }),
        ),
        Effect.asVoid(bridge.generate(owner, { pluginId: "board", prompt: "hi" })),
      ]) {
        assert.strictEqual(yield* codeOf(attempt), "permission_denied");
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("generates in a private folder outside /tmp and checks JSON against the schema", () =>
    Effect.gen(function* () {
      const bridge = yield* FwaiPluginBridgeService;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      yield* install({ ...base, permissions: ["model:generate"] });
      generated.length = 0;
      reply = Effect.succeed({ text: '{"title":"Plan"}' });
      const schema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      };
      const result = yield* bridge.generate(owner, {
        pluginId: "board",
        system: "Be brief.",
        prompt: "Title this.",
        jsonSchema: schema,
      });
      assert.deepStrictEqual(result.json, { title: "Plan" });
      const [input] = generated;
      assert.isTrue(input!.cwd.startsWith(config.stateDir));
      assert.notMatch(input!.cwd, /^\/(?:private\/)?tmp\//u);
      assert.include(input!.system, '"required":["title"]');
      assert.isFalse(yield* fs.exists(input!.cwd));
      reply = Effect.succeed({ text: '{"name":"Plan"}' });
      assert.strictEqual(
        yield* codeOf(
          bridge.generate(owner, { pluginId: "board", prompt: "x", jsonSchema: schema }),
        ),
        "model_failed",
      );
      reply = Effect.succeed({ text: "x".repeat(40_000) });
      assert.strictEqual(
        yield* codeOf(bridge.generate(owner, { pluginId: "board", prompt: "x" })),
        "model_failed",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("runs at most two generations per plugin at once", () =>
    Effect.gen(function* () {
      const bridge = yield* FwaiPluginBridgeService;
      yield* install({ ...base, permissions: ["model:generate"] });
      const release = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      let running = 0;
      reply = Effect.sync(() => (running += 1)).pipe(
        Effect.tap(() => (running === 2 ? Deferred.succeed(started, undefined) : Effect.void)),
        Effect.andThen(Deferred.await(release)),
        Effect.as({ text: "ok" }),
      );
      const held = yield* Effect.forkScoped(
        Effect.forEach([0, 1], () => bridge.generate(owner, { pluginId: "board", prompt: "x" }), {
          concurrency: "unbounded",
        }),
      );
      yield* Deferred.await(started);
      assert.strictEqual(
        yield* codeOf(bridge.generate(owner, { pluginId: "board", prompt: "x" })),
        "rate_limited",
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(held);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("model gate", () => {
  it("caps concurrency and calls per minute, per plugin and for the environment", () => {
    const gate = makeModelGate();
    for (let index = 0; index < MODEL_LIMITS.pluginPerMinute; index++) {
      assert.isNull(gate.enter("a", 1_000));
      gate.leave("a");
    }
    assert.match(gate.enter("a", 1_000) ?? "", /this minute/);
    assert.isNull(gate.enter("a", 62_000));
    gate.leave("a");
    const other = makeModelGate();
    for (const plugin of ["p1", "p1", "p2", "p2"]) assert.isNull(other.enter(plugin, 0));
    assert.match(other.enter("p3", 0) ?? "", /running/);
    other.leave("p1");
    assert.isNull(other.enter("p3", 0));
    const busy = makeModelGate();
    for (let index = 0; index < MODEL_LIMITS.environmentPerMinute; index++) {
      assert.isNull(busy.enter(`p${index}`, 0));
      busy.leave(`p${index}`);
    }
    assert.match(busy.enter("fresh", 0) ?? "", /this minute/);
  });
});
