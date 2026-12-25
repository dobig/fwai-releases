// fwai: where TextGeneration sends untrusted text. Like a review guide, it goes only to an instance
// that says it can run it now, falls back to another such instance, and otherwise fails; it never
// lands on the selected instance anyway. A runner that did not opt in refuses before it runs.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Calls from "../../../testkit/story/Calls.ts";
import * as StubAdapter from "../../../testkit/story/StubAdapter.ts";
import * as ServerConfig from "../../config.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TextGeneration from "../TextGeneration.ts";
import * as TextGenerators from "../TextGenerators.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const cursor = ProviderInstanceId.make("cursor");
const cursorDriver = ProviderDriverKind.make("cursor");

const snapshotFor = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
): ManagedServerProvider => {
  const snapshot: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: "1970-01-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
    supportsTextGeneration: true,
  };
  return {
    resolveMaintenance: () => Effect.succeed({ provider: driver, packageName: null, update: null }),
    getSnapshot: Effect.succeed(snapshot),
    refresh: Effect.succeed(snapshot),
    streamChanges: Stream.empty,
    applyUsageLimits: () => Effect.void,
  };
};

const instance = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  calls: Array<ModelSelection>,
  supports: boolean | undefined,
): ProviderInstance => ({
  instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: instanceId },
  displayName: undefined,
  enabled: true,
  snapshot: snapshotFor(instanceId, driver),
  orchestrationAdapter: StubAdapter.make({
    key: instanceId,
    config: { driver },
    calls: Calls.make(Quiescence.makeController().tracker),
    turns: new Map(),
  }),
  textGeneration: TextGenerationOperations.fromRunner(
    "Test",
    (request) =>
      Effect.sync(() => calls.push(request.modelSelection)).pipe(
        Effect.andThen(
          TextGenerationOperations.decodeJsonReply(request, "Test", JSON.stringify({ text: "ok" })),
        ),
      ),
    { supportsUntrustedText: true },
  ),
  ...(supports === undefined ? {} : { supportsUntrustedText: Effect.succeed(supports) }),
});

const serviceWith = (instances: ReadonlyArray<ProviderInstance>) =>
  TextGeneration.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              ...empty,
              listInstances: Effect.succeed(instances),
              getInstance: (id) =>
                Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
            }),
          ),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        TextGenerators.layer.pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("no text generator is configured here")),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        Layer.effect(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          SourceControlProviderRegistry.makeWithProviders([]),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
              TestSourceControlHost.layer(),
              ServerConfig.layerTest(process.cwd(), { prefix: "fwai-untrusted-routing-" }),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        ProviderInstallationGate.layer,
      ).pipe(Layer.provideMerge(ServerSettings.layerTest())),
    ),
  );

const request = (instanceId: ProviderInstanceId) => ({
  cwd: "/nowhere",
  system: "",
  prompt: "Hello",
  modelSelection: { instanceId, model: "some-model" },
});

describe("untrusted text routing", () => {
  it.effect("falls back from an instance that cannot run it to one that can", () =>
    Effect.gen(function* () {
      const calls: Array<ModelSelection> = [];
      const service = yield* serviceWith([
        instance(cursor, cursorDriver, calls, undefined),
        instance(claude, claudeDriver, calls, true),
      ]);
      const result = yield* service.generateUntrustedText!(request(cursor));
      assert.strictEqual(result.text, "ok");
      assert.deepStrictEqual(
        calls.map((selection) => selection.instanceId),
        [claude],
      );
    }),
  );

  it.effect("fails instead of running on the selected instance when none can", () =>
    Effect.gen(function* () {
      const calls: Array<ModelSelection> = [];
      const service = yield* serviceWith([
        instance(cursor, cursorDriver, calls, undefined),
        // Claude here says it cannot (say, a CLI too old): it is no fallback either.
        instance(claude, claudeDriver, calls, false),
      ]);
      const failure = yield* Effect.flip(service.generateUntrustedText!(request(cursor)));
      assert.match(failure.detail, /^No text generation model can run without tools/);
      assert.deepStrictEqual(calls, []);
    }),
  );

  it.effect("refuses in a runner that did not opt in, before it runs", () =>
    Effect.gen(function* () {
      let ran = false;
      const generation = TextGenerationOperations.fromRunner("Plain", (request) =>
        Effect.sync(() => (ran = true)).pipe(
          Effect.andThen(TextGenerationOperations.decodeJsonReply(request, "Plain", "{}")),
        ),
      );
      const failure = yield* Effect.flip(
        generation.generateUntrustedText({
          cwd: "/nowhere",
          system: "",
          prompt: "Hello",
          modelSelection: { instanceId: cursor, model: "m" },
        }),
      );
      assert.match(failure.detail, /cannot generate text without tools/);
      assert.isFalse(ran);
    }),
  );
});
