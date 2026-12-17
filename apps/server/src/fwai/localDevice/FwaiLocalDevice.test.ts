import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type FwaiGatewayConnectionState,
  type FwaiLocalDeviceState,
} from "@t3tools/contracts";
import { FwaiCloudLinkRequestError } from "@t3tools/shared/fwaiCloudLink";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import * as Settings from "../../serverSettings.ts";
import * as FwaiLocalDevice from "./FwaiLocalDevice.ts";
import * as Platform from "./platform.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const fakeMac: Platform.FwaiLocalPlatformAdapter = {
  platform: "macos",
  describe: Effect.succeed({
    name: "Ada's MacBook",
    osVersion: "15.2",
    arch: "arm64",
    shell: "zsh",
  }),
};

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("local-environment");

/** The local environment, named as settings name it; empty until the user names it. */
const layerLocalEnvironment = Layer.effect(
  ServerEnvironment.ServerEnvironment,
  Effect.map(Settings.ServerSettingsService, (settings) =>
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(LOCAL_ENVIRONMENT_ID),
      getDescriptor: settings.getSettings.pipe(
        Effect.orDie,
        Effect.map(
          (current) =>
            ({
              environmentId: LOCAL_ENVIRONMENT_ID,
              label: current.environmentName,
            }) as ExecutionEnvironmentDescriptor,
        ),
      ),
    }),
  ),
);

const layerStore = (mode: "desktop" | "web") =>
  ServerSecretStore.layer.pipe(
    Layer.provideMerge(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, mode })),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-local-device-test-" })),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
  );

const makeHarness = Effect.gen(function* () {
  const gateway = yield* SubscriptionRef.make<FwaiGatewayConnectionState>({
    status: "signed-out",
  });
  const layer = FwaiLocalDevice.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          FwaiGatewayAuth.FwaiGatewayAuth,
          FwaiGatewayAuth.FwaiGatewayAuth.of({
            state: SubscriptionRef.changes(gateway),
            connect: Effect.die("unused"),
            disconnect: Effect.void,
            accessToken: Effect.succeed("gateway-token"),
            refreshAfterUnauthorized: () => Effect.succeed("gateway-token"),
          }),
        ),
        Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make()),
        layerLocalEnvironment,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("no network in this test")),
        ),
      ),
    ),
  );
  return { gateway, layer };
});

const firstState = (predicate: (state: FwaiLocalDeviceState) => boolean) =>
  Effect.flatMap(FwaiLocalDevice.FwaiLocalDevice, (device) =>
    device.changes.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow)),
  );

describe("FwaiLocalDevice", () => {
  it("formats stored bytes as a stable v4 UUID", () => {
    const bytes = Uint8Array.from({ length: 16 }, (_, index) => index * 17);
    const id = FwaiLocalDevice.deviceIdFromBytes(bytes);
    assert.match(id, UUID);
    assert.strictEqual(FwaiLocalDevice.deviceIdFromBytes(bytes), id);
  });

  it("tells the desktop why the link stopped", () => {
    const classify = FwaiLocalDevice.classifyLinkFailure;
    assert.strictEqual(
      classify(
        new FwaiCloudLinkRequestError({
          step: "environment-token",
          status: 403,
          code: "connect_approval_pending",
        }),
      ).reason,
      "awaiting-device-approval",
    );
    assert.strictEqual(
      classify(new FwaiCloudLinkRequestError({ step: "relay-connect" })).reason,
      "network",
    );
    assert.strictEqual(
      classify(new FwaiCloudLinkRequestError({ step: "relay-connect", status: 502 })).reason,
      "network",
    );
    assert.strictEqual(
      classify(new FwaiCloudLinkRequestError({ step: "relay-token", status: 401 })).reason,
      "error",
    );
    assert.strictEqual(
      classify(new FwaiGatewayAuth.FwaiGatewayTokenUnavailableError({ reason: "signed-out" }))
        .reason,
      "signed-out",
    );
  });

  it("reads the shell from its path", () => {
    assert.strictEqual(Platform.shellFromPath("/bin/zsh"), "zsh");
    assert.strictEqual(Platform.shellFromPath("/opt/homebrew/bin/fish"), "fish");
    assert.strictEqual(
      Platform.shellFromPath("C:\\Program Files\\PowerShell\\7\\pwsh.exe"),
      "pwsh",
    );
    assert.strictEqual(Platform.shellFromPath("/usr/bin/nu"), "other");
    assert.strictEqual(Platform.shellFromPath(undefined), null);
  });

  it.effect("is unavailable outside the desktop's local server", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const error = yield* Effect.flip(
        Effect.flatMap(FwaiLocalDevice.FwaiLocalDevice, (device) => device.state).pipe(
          Effect.provide(harness.layer),
        ),
      );
      assert.strictEqual(error.code, "unavailable");
    }).pipe(
      Effect.provide(Layer.mergeAll(layerStore("web"), Settings.ServerSettingsService.layerTest())),
    ),
  );

  it.effect("reports the device, its key and the switch, and keeps the id", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const read = Effect.flatMap(FwaiLocalDevice.FwaiLocalDevice, (device) => device.state).pipe(
        Effect.provide(harness.layer),
      );
      const state = yield* read;
      assert.match(state.device.deviceId, UUID);
      assert.strictEqual(state.device.name, "Ada's MacBook");
      assert.strictEqual(state.device.environmentId, LOCAL_ENVIRONMENT_ID);
      assert.strictEqual(state.device.platform, "macos");
      assert.strictEqual(state.status.enabled, true);
      assert.isNotNull(state.proofKeyThumbprint);
      assert.strictEqual(state.connection.status, "disconnected");
      assert.strictEqual(state.connection.reason, "gateway-routing-off");

      const again = yield* read;
      assert.strictEqual(again.device.deviceId, state.device.deviceId);
      assert.strictEqual(again.proofKeyThumbprint, state.proofKeyThumbprint);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerStore("desktop"), Settings.ServerSettingsService.layerTest()),
      ),
      Effect.provideService(Platform.PlatformAdapterOverride, fakeMac),
    ),
  );

  it.effect("turns the switch off and on through settings", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const device = yield* FwaiLocalDevice.FwaiLocalDevice;
        assert.strictEqual((yield* device.setEnabled(false)).status.enabled, false);
        const settings = yield* Settings.ServerSettingsService;
        assert.strictEqual((yield* settings.getSettings).fwaiLocalExecEnabled, false);
        assert.strictEqual((yield* device.setEnabled(true)).status.enabled, true);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerStore("desktop"), Settings.ServerSettingsService.layerTest()),
      ),
      Effect.provideService(Platform.PlatformAdapterOverride, fakeMac),
    ),
  );

  it.effect("goes by its local environment's name and follows a rename", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const named = yield* firstState((state) => state.device.name === "Studio");
        assert.strictEqual(named.status.name, "Studio");

        const settings = yield* Settings.ServerSettingsService;
        yield* settings.updateSettings({ environmentName: "Desk" });
        const renamed = yield* firstState((state) => state.device.name === "Desk");
        assert.strictEqual(renamed.status.name, "Desk");
        assert.strictEqual(renamed.device.environmentId, LOCAL_ENVIRONMENT_ID);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerStore("desktop"),
          Settings.ServerSettingsService.layerTest({ environmentName: "Studio" }),
        ),
      ),
      Effect.provideService(Platform.PlatformAdapterOverride, fakeMac),
    ),
  );

  it.effect("follows the gateway account while routing is on", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const routedButSignedOut = yield* firstState(
          (state) => state.connection.reason === "signed-out",
        );
        assert.strictEqual(routedButSignedOut.connection.status, "disconnected");

        yield* SubscriptionRef.set(harness.gateway, { status: "connected", username: "ada" });
        // This test build has no control plane URL, so the link stops there.
        const linked = yield* firstState(
          (state) => state.connection.reason === "no-cloud-environment",
        );
        assert.strictEqual(
          linked.connection.message,
          "This build has no cloud environment service.",
        );

        // Signing the desktop out ends the gateway session; the link stops with it.
        yield* SubscriptionRef.set(harness.gateway, { status: "signed-out" });
        yield* firstState((state) => state.connection.reason === "signed-out");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerStore("desktop"),
          Settings.ServerSettingsService.layerTest({ fwaiGatewayEnabled: true }),
        ),
      ),
      Effect.provideService(Platform.PlatformAdapterOverride, fakeMac),
    ),
  );
});
