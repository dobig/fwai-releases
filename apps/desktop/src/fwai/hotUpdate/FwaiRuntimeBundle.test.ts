import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import { DEFAULT_DESKTOP_SETTINGS } from "../../settings/DesktopAppSettings.ts";
import * as DesktopUpdatePolicy from "../../updates/DesktopUpdatePolicy.ts";
import type * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as FwaiRuntimeBundle from "./FwaiRuntimeBundle.ts";
import {
  bundleFiles,
  makeRelease,
  RUNTIME,
  signedAt,
  testChain,
  text,
  type TestFile,
  type TestRelease,
} from "./hotUpdate.testkit.ts";
import { emptyRecord, type HotUpdateRecord, readActiveId, readRecord } from "./hotUpdateRecord.ts";

const PACKAGE = { version: "1.0.0", fingerprint: RUNTIME, commit: "pkg" };

/** A bundle as the installer leaves it: its files, the runtime manifest and the signed update. */
const writeBundle = Effect.fn("test.writeBundle")(function* (
  runtimeDir: string,
  release: TestRelease,
  files: ReadonlyArray<TestFile>,
  fingerprint = RUNTIME,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = `${runtimeDir}/${release.manifest.id}`;
  for (const file of files) {
    yield* fs.makeDirectory(`${root}/${file.path.slice(0, file.path.lastIndexOf("/"))}`, {
      recursive: true,
    });
    yield* fs.writeFile(`${root}/${file.path}`, file.bytes);
  }
  yield* fs.writeFileString(
    `${root}/manifest.json`,
    JSON.stringify({ format: 1, fingerprint, version: "1.0.0", commit: release.manifest.commit }),
  );
  yield* fs.writeFileString(`${root}/update.json`, release.response);
  return root;
});

const release = (id: string, createdAt = signedAt(2)) =>
  makeRelease({ id, createdAt, files: bundleFiles(id), signer: testChain().desktop });

const setup = Effect.fn("setup")(function* (input: {
  readonly isPackaged?: boolean;
  readonly offReason?: string;
  readonly bundleFingerprint?: string;
  readonly withClient?: boolean;
  readonly localEnvironmentEnabled?: boolean;
  readonly wslOnly?: boolean;
  readonly wslBackendEnabled?: boolean;
  readonly record?: (record: HotUpdateRecord) => HotUpdateRecord;
  readonly tamper?: boolean;
  readonly packageVersion?: string;
  readonly active?: string | null;
  readonly unsigned?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-runtime-bundle-" });
  const appPath = `${root}/app`;
  yield* fs.makeDirectory(appPath, { recursive: true });
  yield* fs.writeFileString(
    `${appPath}/package.json`,
    JSON.stringify({ fwaiDesktopRuntime: { format: 1, fingerprint: RUNTIME, commit: "pkg" } }),
  );
  const runtimeDir = `${root}/home/userdata/desktop-runtime`;
  const b1 = release("b1");
  const files = bundleFiles("b1").filter(
    (file) => input.withClient !== false || !file.path.endsWith("index.html"),
  );
  const bundle = yield* writeBundle(runtimeDir, b1, files, input.bundleFingerprint);
  yield* writeBundle(runtimeDir, release("b0", signedAt(1)), bundleFiles("b0"));
  if (input.unsigned === true) yield* fs.remove(`${bundle}/update.json`);
  if (input.tamper === true) {
    yield* fs.writeFile(`${bundle}/apps/server/dist/bin.mjs`, text("server b2\n"));
  }
  yield* fs.writeFileString(
    `${runtimeDir}/hot-update.json`,
    JSON.stringify((input.record ?? ((record) => record))(emptyRecord(PACKAGE))),
  );
  if (input.active !== null) {
    yield* fs.writeFileString(
      `${runtimeDir}/active.json`,
      JSON.stringify({ id: input.active ?? "b1" }),
    );
  }
  const environment = yield* DesktopEnvironment.DesktopEnvironment.pipe(
    Effect.provide(
      DesktopEnvironment.layer({
        dirname: `${appPath}/apps/desktop/dist-electron`,
        homeDirectory: root,
        platform: "darwin",
        processArch: "arm64",
        appVersion: input.packageVersion ?? "1.0.0",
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
  const startup = yield* FwaiRuntimeBundle.resolveActiveRuntime(environment, {
    offReason: input.offReason,
    rootPem: testChain().rootPem,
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
  return {
    root,
    environment,
    startup,
    active: startup.active,
    bundle,
    record: Option.getOrUndefined(yield* readRecord(runtimeDir)),
    activeId: Option.getOrUndefined(yield* readActiveId(runtimeDir)),
  };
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

const runtimeOf = (startup: FwaiRuntimeBundle.FwaiRuntimeStartup) =>
  Option.some(FwaiRuntimeBundle.FwaiRuntimeBundle.of(startup));

describe("FwaiRuntimeBundle", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("loads a signed bundle built for this shell's runtime, UI and server together", () =>
      Effect.gen(function* () {
        // WSL-only waits for the WSL backend to be enabled; until then the primary is local.
        const staged = yield* setup({ wslOnly: true, wslBackendEnabled: false });
        assert.strictEqual(staged.active._tag, "Bundle", JSON.stringify(staged.active));
        const { environment, startup, active, bundle } = yield* setup({});
        assert.strictEqual(active._tag, "Bundle");
        const runtime = runtimeOf(startup);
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
          // Policy off, a policy mirror, or a build without hot updates (hotUpdateGate.ts).
          { offReason: "updates are off by policy" },
          // The WSL primary always runs the package's server, so the UI must stay with it.
          { wslOnly: true, wslBackendEnabled: true },
          { localEnvironmentEnabled: false },
          // A server file changed after it was installed: the launch hashes the server.
          { tamper: true },
        ]) {
          const { environment, startup, active } = yield* setup(input);
          assert.strictEqual(active._tag, "Builtin", JSON.stringify(input));
          const runtime = runtimeOf(startup);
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
        const off = yield* setup({ offReason: "updates are off by policy" });
        assert.strictEqual(off.startup.hotUpdates, undefined);
        // Settings' About still names the commit the package was built from.
        assert.strictEqual(off.startup.packageCommit, "pkg");
        const tampered = yield* setup({ tamper: true });
        assert.deepStrictEqual(tampered.record?.failed, ["b1"]);
        assert.strictEqual(tampered.activeId, undefined);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "marks a new update's first launch, and goes back if that launch never finished",
      () =>
        Effect.gen(function* () {
          const first = yield* setup({
            record: (record) => ({
              ...record,
              confirmed: "b0",
              pending: { id: "b1", launched: false },
            }),
          });
          assert(first.active._tag === "Bundle" && first.active.pending);
          assert.deepStrictEqual(first.record?.pending, { id: "b1", launched: true });

          const crashed = yield* setup({
            record: (record) => ({
              ...record,
              confirmed: "b0",
              pending: { id: "b1", launched: true },
            }),
          });
          assert(crashed.active._tag === "Bundle" && !crashed.active.pending);
          assert.strictEqual(crashed.active.id, "b0");
          assert.strictEqual(crashed.activeId, "b0");
          assert.deepStrictEqual(crashed.record?.failed, ["b1"]);
          assert.strictEqual(crashed.record?.pending, null);
          assert.strictEqual(crashed.record?.rolledBack?.commit, "commit-b1");

          // With nothing confirmed before it, the package's own UI and server.
          const alone = yield* setup({
            record: (record) => ({ ...record, pending: { id: "b1", launched: true } }),
          });
          assert.strictEqual(alone.active._tag, "Builtin");
          assert.strictEqual(alone.activeId, undefined);

          // A failed id is never loaded again, even if the pointer still names it.
          const again = yield* setup({ record: (record) => ({ ...record, failed: ["b1"] }) });
          assert.strictEqual(again.active._tag, "Builtin");
        }).pipe(Effect.scoped),
    );

    it.effect("drops every hot update once a new package is installed", () =>
      Effect.gen(function* () {
        const { active, record, activeId } = yield* setup({
          packageVersion: "1.0.1",
          record: (value) => ({ ...value, confirmed: "b1" }),
        });
        assert.strictEqual(active._tag, "Builtin");
        assert.strictEqual(activeId, undefined);
        assert.strictEqual(record?.confirmed, null);
        assert.strictEqual(record?.package.version, "1.0.1");
      }).pipe(Effect.scoped),
    );

    it.effect("names an unsigned update it went back from by its runtime manifest", () =>
      Effect.gen(function* () {
        const { record } = yield* setup({
          unsigned: true,
          record: (value) => ({ ...value, pending: { id: "b1", launched: true } }),
        });
        assert.deepStrictEqual(record?.failed, ["b1"]);
        assert.strictEqual(record?.rolledBack?.version, "1.0.0");
        assert.strictEqual(record?.rolledBack?.commit, "commit-b1");
      }).pipe(Effect.scoped),
    );

    it.effect("decides with the saved settings, loaded into the app's own settings", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root, environment } = yield* setup({});
        yield* fs.writeFileString(
          environment.desktopSettingsPath,
          JSON.stringify({ localEnvironmentEnabled: false }),
        );
        // As main.ts builds them: the app's settings beside the runtime decision.
        const built = Layer.mergeAll(
          DesktopAppSettings.layer,
          FwaiRuntimeBundle.layerWithRoot(testChain().rootPem),
        ).pipe(
          Layer.provide(DesktopUpdatePolicy.layerTest()),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
              DesktopConfig.layerTest({ T3CODE_HOME: `${root}/home` }),
              NodeCrypto.layer,
            ),
          ),
        );
        const { startup, settings } = yield* Effect.gen(function* () {
          return {
            startup: yield* FwaiRuntimeBundle.FwaiRuntimeBundle,
            settings: yield* (yield* DesktopAppSettings.DesktopAppSettings).get,
          };
        }).pipe(Effect.provide(built));
        assert.deepStrictEqual(startup.active, {
          _tag: "Builtin",
          reason: "the local environment is off",
        });
        assert.isFalse(settings.localEnvironmentEnabled, "the app's settings were loaded");
      }).pipe(Effect.scoped),
    );
  });
});
