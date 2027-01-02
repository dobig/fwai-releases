import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ATOMIC_WRITE_TEMP_PREFIX } from "@t3tools/shared/atomicWrite";
import type * as PlatformError from "effect/PlatformError";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopSavedEnvironments from "../settings/DesktopSavedEnvironments.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const layerSafeStorage = Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
  isEncryptionAvailable: Effect.succeed(true),
  encryptString: (value) => Effect.succeed(textEncoder.encode(`encrypted:${value}`)),
  decryptString: (value) => Effect.succeed(textDecoder.decode(value).slice("encrypted:".length)),
  selectedStorageBackend: Effect.succeedNone,
} satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);

function layerFor(baseDir: string) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
    ),
  );
  const dependencies = Layer.mergeAll(
    layerEnvironment,
    layerSafeStorage,
    NodeServices.layer,
    NodeCrypto.layer,
  );
  return Layer.mergeAll(DesktopClientSettings.layer, DesktopConnectionCatalogStore.layer).pipe(
    Layer.provideMerge(DesktopSavedEnvironments.layer),
    Layer.provideMerge(dependencies),
  );
}

const withStores = <A, E, R>(
  effect: (files: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly writeBlank: (
      path: string,
      contents: string,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-power-loss-test-",
    });
    const writeBlank = (filePath: string, contents: string) =>
      fileSystem
        .makeDirectory(path.dirname(filePath), { recursive: true })
        .pipe(Effect.andThen(fileSystem.writeFileString(filePath, contents)));
    return yield* effect({ fileSystem, writeBlank }).pipe(Effect.provide(layerFor(baseDir)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const clientSettings: ClientSettings = {
  ...DEFAULT_CLIENT_SETTINGS,
  confirmThreadDelete: false,
  fontSizeCode: 15,
};

// What a save cut off by power loss leaves behind: zero-filled blocks or an empty file.
const blankContents = [
  { label: "zero-filled", contents: "\0".repeat(512) },
  { label: "empty", contents: "" },
  { label: "whitespace and NULs", contents: "\0\0\n \0" },
] as const;

describe("desktop state files after power loss", () => {
  it.effect.each(blankContents)(
    "client settings start from defaults and save again when the file is $label",
    ({ contents }) =>
      withStores(({ writeBlank }) =>
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const settings = yield* DesktopClientSettings.DesktopClientSettings;
          yield* writeBlank(environment.clientSettingsPath, contents);

          assert.deepEqual(yield* settings.get, Option.none());

          yield* settings.set(clientSettings);
          assert.deepEqual(yield* settings.get, Option.some(clientSettings));
        }),
      ),
  );

  it.effect("client settings that are damaged but not blank still fail to read", () =>
    withStores(({ writeBlank }) =>
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* writeBlank(environment.clientSettingsPath, '{"settings":\0\0\0');

        const error = yield* Effect.flip(settings.get);
        assert.equal(error._tag, "DesktopClientSettingsReadError");
      }),
    ),
  );

  it.effect.each(blankContents)(
    "the connection catalog reads as new and saves again when the file is $label",
    ({ contents }) =>
      withStores(({ fileSystem, writeBlank }) =>
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const path = yield* Path.Path;
          const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
          const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
          yield* writeBlank(catalogPath, contents);

          assert.deepEqual(yield* store.get, Option.none());

          const catalog = '{"schemaVersion":1,"targets":[]}';
          assert.isTrue(yield* store.set(catalog));
          assert.deepEqual(yield* store.get, Option.some(catalog));
          const leftovers = (yield* fileSystem.readDirectory(environment.stateDir)).filter(
            (name) =>
              name.startsWith("connection-catalog.json.") ||
              name.startsWith(ATOMIC_WRITE_TEMP_PREFIX),
          );
          assert.deepEqual(leftovers, []);
        }),
      ),
  );
});
