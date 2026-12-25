import {
  FWAI_DESKTOP_RUNTIME_ACTIVE_FILE,
  FWAI_DESKTOP_RUNTIME_CLIENT_DIR,
  FWAI_DESKTOP_RUNTIME_DIR,
  FWAI_DESKTOP_RUNTIME_ENABLE_ENV,
  FWAI_DESKTOP_RUNTIME_MANIFEST_FILE,
  FWAI_DESKTOP_RUNTIME_SERVER_ENTRY,
  FwaiDesktopRuntimeActive,
  FwaiDesktopRuntimeManifest,
  FwaiDesktopRuntimeShell,
} from "@t3tools/shared/fwaiDesktopRuntime";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import type * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import { RUNTIME_BUILTIN_ROOT_ENV, RUNTIME_BUNDLE_ROOT_ENV } from "./serverModuleHooks.ts";

/** Built beside the other preloads by apps/desktop/vite.config.ts. */
const SERVER_MODULE_HOOKS_FILE = "fwaiServerModuleHooks.cjs";
const NO_ACTIVE_BUNDLE = "no active runtime bundle";

export type FwaiActiveRuntime =
  | { readonly _tag: "Builtin"; readonly reason: string }
  | {
      readonly _tag: "Bundle";
      readonly id: string;
      readonly root: string;
      readonly manifest: FwaiDesktopRuntimeManifest;
    };

/**
 * The web client and local server this launch uses, chosen once at startup so both always come
 * from the same place: the package's own, or a runtime bundle under `<stateDir>/desktop-runtime`.
 * SSH and WSL backends keep the package's server, so a WSL-only primary keeps the package's UI.
 */
export class FwaiRuntimeBundle extends Context.Service<
  FwaiRuntimeBundle,
  { readonly active: FwaiActiveRuntime }
>()("@t3tools/desktop/fwai/hotUpdate/FwaiRuntimeBundle") {}

const decodePackageRuntime = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ fwaiDesktopRuntime: FwaiDesktopRuntimeShell })),
);
const decodeActive = Schema.decodeUnknownOption(Schema.fromJsonString(FwaiDesktopRuntimeActive));
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(FwaiDesktopRuntimeManifest),
);

const builtin = (reason: string): FwaiActiveRuntime => ({ _tag: "Builtin", reason });

export const resolveActiveRuntime = Effect.fn("desktop.fwaiRuntimeBundle.resolve")(function* (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  input: {
    readonly enabled: boolean;
    readonly settings: Pick<
      DesktopAppSettings.DesktopSettings,
      "localEnvironmentEnabled" | "wslOnly" | "wslBackendEnabled"
    >;
  },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { path } = environment;
  const readText = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.option, Effect.map(Option.getOrUndefined));

  if (!environment.isPackaged) return builtin("development build");
  if (!input.enabled)
    return builtin(`runtime bundles are off (${FWAI_DESKTOP_RUNTIME_ENABLE_ENV})`);
  // Changing either setting relaunches the app, so this decision holds for the whole launch.
  if (!input.settings.localEnvironmentEnabled) return builtin("the local environment is off");
  if (input.settings.wslOnly && input.settings.wslBackendEnabled) {
    return builtin("the WSL-only backend runs the packaged server");
  }
  const packageJson = yield* readText(path.join(environment.appRoot, "package.json"));
  const shell = Option.getOrUndefined(decodePackageRuntime(packageJson));
  if (shell === undefined) return builtin("the package has no runtime fingerprint");

  const runtimeDir = path.join(environment.stateDir, FWAI_DESKTOP_RUNTIME_DIR);
  const activeText = yield* readText(path.join(runtimeDir, FWAI_DESKTOP_RUNTIME_ACTIVE_FILE));
  if (activeText === undefined) return builtin(NO_ACTIVE_BUNDLE);
  const active = Option.getOrUndefined(decodeActive(activeText));
  if (active === undefined) return builtin("invalid active runtime pointer");

  const root = path.join(runtimeDir, active.id);
  const manifest = Option.getOrUndefined(
    decodeManifest(yield* readText(path.join(root, FWAI_DESKTOP_RUNTIME_MANIFEST_FILE))),
  );
  if (manifest === undefined) return builtin(`runtime bundle ${active.id} has no valid manifest`);
  if (manifest.fingerprint !== shell.fwaiDesktopRuntime.fingerprint) {
    return builtin(
      `runtime bundle ${active.id} is for runtime ${manifest.fingerprint}, not ${shell.fwaiDesktopRuntime.fingerprint}`,
    );
  }
  for (const required of [
    FWAI_DESKTOP_RUNTIME_SERVER_ENTRY,
    path.join(FWAI_DESKTOP_RUNTIME_CLIENT_DIR, "index.html"),
  ]) {
    const exists = yield* fileSystem
      .exists(path.join(root, required))
      .pipe(Effect.orElseSucceed(() => false));
    if (!exists) return builtin(`runtime bundle ${active.id} is missing ${required}`);
  }
  return { _tag: "Bundle", id: active.id, root, manifest } satisfies FwaiActiveRuntime;
});

export const layer = Layer.effect(
  FwaiRuntimeBundle,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const enabled = yield* Config.String(FWAI_DESKTOP_RUNTIME_ENABLE_ENV).pipe(
      Config.map((value) => value === "1"),
      Config.withDefault(false),
    );
    const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
    const active = yield* resolveActiveRuntime(environment, { enabled, settings }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not resolve the runtime bundle", cause).pipe(
          Effect.as(builtin("runtime bundle resolution failed")),
        ),
      ),
    );
    yield* active._tag === "Bundle"
      ? Effect.logInfo("Loading the web client and local server from a runtime bundle", {
          id: active.id,
          root: active.root,
          version: active.manifest.version,
          commit: active.manifest.commit,
        })
      : (active.reason === NO_ACTIVE_BUNDLE || !environment.isPackaged || !enabled
          ? Effect.logDebug
          : Effect.logInfo)("Using the packaged web client and local server", {
          reason: active.reason,
        });
    return FwaiRuntimeBundle.of({ active });
  }),
).pipe(Layer.provide(DesktopAppSettings.layer));

type Runtime = Option.Option<FwaiRuntimeBundle["Service"]>;

/**
 * The one read of the decision for both hooks (`fwai://` assets in DesktopApp.ts, the primary
 * server in DesktopBackendConfiguration.ts): they must see the same service or the UI and the
 * server split.
 */
export const current = Effect.serviceOption(FwaiRuntimeBundle);

const activeBundle = (runtime: Runtime) =>
  Option.isSome(runtime) && runtime.value.active._tag === "Bundle"
    ? runtime.value.active
    : undefined;

export function clientAssetsDir(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  runtime: Runtime,
): string {
  const bundle = activeBundle(runtime);
  return bundle === undefined
    ? environment.clientAssetsDir
    : environment.path.join(bundle.root, FWAI_DESKTOP_RUNTIME_CLIENT_DIR);
}

/** Points the local server at the bundle's entry and lets its packages resolve from the package. */
export function withRuntimeBundle(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  runtime: Runtime,
  config: DesktopBackendManager.DesktopBackendStartConfig,
): DesktopBackendManager.DesktopBackendStartConfig {
  const bundle = activeBundle(runtime);
  if (bundle === undefined) return config;
  const entryPath = environment.path.join(bundle.root, FWAI_DESKTOP_RUNTIME_SERVER_ENTRY);
  const hooksPath = environment.path.join(environment.dirname, SERVER_MODULE_HOOKS_FILE);
  return {
    ...config,
    args: config.args.flatMap((arg) =>
      arg === config.entryPath ? ["--require", hooksPath, entryPath] : [arg],
    ),
    entryPath,
    env: {
      ...config.env,
      [RUNTIME_BUNDLE_ROOT_ENV]: bundle.root,
      [RUNTIME_BUILTIN_ROOT_ENV]: environment.serverRoot,
    },
  };
}
