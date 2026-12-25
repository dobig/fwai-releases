import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { DEFAULT_DESKTOP_SETTINGS } from "../../settings/DesktopAppSettings.ts";
import type * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as FwaiRuntimeBundle from "./FwaiRuntimeBundle.ts";

const FINGERPRINT = "a".repeat(64);

const setup = Effect.fn("setup")(function* (input: {
  readonly isPackaged?: boolean;
  readonly bundleFingerprint?: string;
  readonly withClient?: boolean;
  readonly enabled?: boolean;
  readonly localEnvironmentEnabled?: boolean;
  readonly wslOnly?: boolean;
  readonly wslBackendEnabled?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-runtime-bundle-" });
  const appPath = `${root}/app`;
  yield* fs.makeDirectory(appPath, { recursive: true });
  yield* fs.writeFileString(
    `${appPath}/package.json`,
    JSON.stringify({ fwaiDesktopRuntime: { format: 1, fingerprint: FINGERPRINT, commit: "c" } }),
  );
  const bundle = `${root}/home/userdata/desktop-runtime/b1`;
  yield* fs.makeDirectory(`${bundle}/apps/server/dist/client`, { recursive: true });
  yield* fs.writeFileString(`${bundle}/apps/server/dist/bin.mjs`, "");
  if (input.withClient !== false) {
    yield* fs.writeFileString(`${bundle}/apps/server/dist/client/index.html`, "");
  }
  yield* fs.writeFileString(
    `${bundle}/manifest.json`,
    JSON.stringify({
      format: 1,
      fingerprint: input.bundleFingerprint ?? FINGERPRINT,
      version: "1.0.0",
      commit: "c",
    }),
  );
  yield* fs.writeFileString(`${root}/home/userdata/desktop-runtime/active.json`, '{"id":"b1"}');
  const environment = yield* DesktopEnvironment.DesktopEnvironment.pipe(
    Effect.provide(
      DesktopEnvironment.layer({
        dirname: `${appPath}/apps/desktop/dist-electron`,
        homeDirectory: root,
        platform: "darwin",
        processArch: "arm64",
        appVersion: "1.0.0",
        appPath,
        isPackaged: input.isPackaged ?? true,
        resourcesPath: root,
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodePath.layerPosix,
            DesktopConfig.layerTest({ T3CODE_HOME: `${root}/home` }),
          ),
        ),
      ),
    ),
  );
  const active = yield* FwaiRuntimeBundle.resolveActiveRuntime(environment, {
    enabled: input.enabled ?? true,
    settings: {
      ...DEFAULT_DESKTOP_SETTINGS,
      ...(input.localEnvironmentEnabled === undefined
        ? {}
        : { localEnvironmentEnabled: input.localEnvironmentEnabled }),
      ...(input.wslOnly === undefined ? {} : { wslOnly: input.wslOnly }),
      ...(input.wslBackendEnabled === undefined
        ? {}
        : { wslBackendEnabled: input.wslBackendEnabled }),
    },
  });
  return { environment, active, bundle };
});

const startConfig = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
): DesktopBackendManager.DesktopBackendStartConfig => ({
  executablePath: "/electron",
  entryPath: environment.backendEntryPath,
  cwd: "/home",
  args: [
    "--require",
    environment.compileCachePath,
    environment.backendEntryPath,
    "--bootstrap-fd",
    "3",
  ],
  env: { ELECTRON_RUN_AS_NODE: "1" },
  extendEnv: true,
  bootstrap: {} as DesktopBackendManager.DesktopBackendStartConfig["bootstrap"],
  bootstrapDelivery: "fd3",
  httpBaseUrl: new URL("http://127.0.0.1:1"),
  captureOutput: true,
  preflightFailure: Option.none(),
});

describe("FwaiRuntimeBundle", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("loads a bundle built for this shell's runtime, UI and server together", () =>
      Effect.gen(function* () {
        // WSL-only waits for the WSL backend to be enabled; until then the primary is local.
        const staged = yield* setup({ wslOnly: true, wslBackendEnabled: false });
        assert.strictEqual(staged.active._tag, "Bundle");
        const { environment, active, bundle } = yield* setup({});
        assert.strictEqual(active._tag, "Bundle");
        const runtime = Option.some(FwaiRuntimeBundle.FwaiRuntimeBundle.of({ active }));
        assert.strictEqual(
          FwaiRuntimeBundle.clientAssetsDir(environment, runtime),
          `${bundle}/apps/server/dist/client`,
        );
        const config = FwaiRuntimeBundle.withRuntimeBundle(
          environment,
          runtime,
          startConfig(environment),
        );
        const entry = `${bundle}/apps/server/dist/bin.mjs`;
        const hooks = `${environment.dirname}/fwaiServerModuleHooks.cjs`;
        assert.deepStrictEqual(config.args, [
          "--require",
          environment.compileCachePath,
          "--require",
          hooks,
          entry,
          "--bootstrap-fd",
          "3",
        ]);
        assert.strictEqual(config.entryPath, entry);
        assert.strictEqual(config.env.T3CODE_FWAI_RUNTIME_BUNDLE_ROOT, bundle);
        assert.strictEqual(config.env.T3CODE_FWAI_RUNTIME_BUILTIN_ROOT, environment.serverRoot);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the packaged UI and server for any bundle it cannot vouch for", () =>
      Effect.gen(function* () {
        for (const input of [
          { bundleFingerprint: "b".repeat(64) },
          { withClient: false },
          { isPackaged: false },
          { enabled: false },
          // The WSL primary always runs the package's server, so the UI must stay with it.
          { wslOnly: true, wslBackendEnabled: true },
          { localEnvironmentEnabled: false },
        ]) {
          const { environment, active } = yield* setup(input);
          assert.strictEqual(active._tag, "Builtin", JSON.stringify(input));
          const runtime = Option.some(FwaiRuntimeBundle.FwaiRuntimeBundle.of({ active }));
          assert.strictEqual(
            FwaiRuntimeBundle.clientAssetsDir(environment, runtime),
            environment.clientAssetsDir,
          );
          const config = startConfig(environment);
          assert.strictEqual(
            FwaiRuntimeBundle.withRuntimeBundle(environment, runtime, config),
            config,
          );
        }
      }).pipe(Effect.scoped),
    );
  });
});
