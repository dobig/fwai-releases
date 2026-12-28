import {
  FWAI_DESKTOP_RUNTIME_CLIENT_DIR,
  FWAI_DESKTOP_RUNTIME_DIR,
  FWAI_DESKTOP_RUNTIME_MANIFEST_FILE,
  FWAI_DESKTOP_RUNTIME_SERVER_ENTRY,
  FwaiDesktopRuntimeManifest,
  FwaiDesktopRuntimeShell,
} from "@t3tools/shared/fwaiDesktopRuntime";
import type { FwaiDesktopUpdateBundle } from "@t3tools/shared/fwaiDesktopUpdate";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import type * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopUpdatePolicy from "../../updates/DesktopUpdatePolicy.ts";
import { BUILT_IN_UPDATES_ROOT, HOT_UPDATE_CHANNEL, hotUpdateOffReason } from "./hotUpdateGate.ts";
import {
  emptyRecord,
  type HotUpdateRecord,
  HOT_UPDATE_RESPONSE_FILE,
  type PackageIdentity,
  readActiveId,
  readRecord,
  rollBackRecord,
  writeActiveId,
  writeRecord,
} from "./hotUpdateRecord.ts";
import { checkSignedResponse, verifyInstalledBundle } from "./hotUpdateVerify.ts";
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
      readonly update: FwaiDesktopUpdateBundle;
      /** First launch of this update: it is confirmed once its server and window are up. */
      readonly pending: boolean;
    };

export interface FwaiRuntimeStartup {
  readonly active: FwaiActiveRuntime;
  /** Undefined while hot updates are off or the package has no runtime fingerprint. */
  readonly hotUpdates:
    | {
        readonly runtimeDir: string;
        readonly rootPem: string;
        readonly package: PackageIdentity;
        readonly record: HotUpdateRecord;
      }
    | undefined;
  /** With hot updates off: the commit the package's runtime record names, for Settings. */
  readonly packageCommit?: string;
}

/**
 * The web client and local server this launch uses, chosen once at startup so both always come
 * from the same place: the package's own, or a hot update under `<stateDir>/desktop-runtime`.
 * SSH and WSL backends keep the package's server, so a WSL-only primary keeps the package's UI.
 */
export class FwaiRuntimeBundle extends Context.Service<FwaiRuntimeBundle, FwaiRuntimeStartup>()(
  "@t3tools/desktop/fwai/hotUpdate/FwaiRuntimeBundle",
) {}

const decodePackageRuntime = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ fwaiDesktopRuntime: FwaiDesktopRuntimeShell })),
);
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(FwaiDesktopRuntimeManifest),
);

const builtin = (reason: string): FwaiActiveRuntime => ({ _tag: "Builtin", reason });

const samePackage = (a: PackageIdentity, b: PackageIdentity) =>
  a.version === b.version && a.fingerprint === b.fingerprint && a.commit === b.commit;

export const resolveActiveRuntime = Effect.fn("desktop.fwaiRuntimeBundle.resolve")(function* (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  input: {
    /** From `hotUpdateOffReason`; undefined when hot updates are on. */
    readonly offReason: string | undefined;
    readonly rootPem: string | undefined;
    readonly settings: Pick<
      DesktopAppSettings.DesktopSettings,
      "localEnvironmentEnabled" | "wslOnly" | "wslBackendEnabled"
    >;
  },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readText = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.option, Effect.map(Option.getOrUndefined));
  if (!environment.isPackaged)
    return { active: builtin("development build"), hotUpdates: undefined };
  const packageJson = yield* readText(path.join(environment.appRoot, "package.json"));
  const shell = Option.getOrUndefined(decodePackageRuntime(packageJson));
  const off = (reason: string): FwaiRuntimeStartup => ({
    active: builtin(reason),
    hotUpdates: undefined,
    ...(shell === undefined ? {} : { packageCommit: shell.fwaiDesktopRuntime.commit }),
  });
  if (input.offReason !== undefined || input.rootPem === undefined) {
    return off(input.offReason ?? "built without hot updates");
  }
  const rootPem = input.rootPem;
  if (shell === undefined) return off("the package has no runtime fingerprint");
  const pkg: PackageIdentity = {
    version: environment.appVersion,
    fingerprint: shell.fwaiDesktopRuntime.fingerprint,
    commit: shell.fwaiDesktopRuntime.commit,
  };
  const runtimeDir = path.join(environment.stateDir, FWAI_DESKTOP_RUNTIME_DIR);

  let record = Option.getOrUndefined(yield* readRecord(runtimeDir)) ?? emptyRecord(pkg);
  let activeId = Option.getOrUndefined(yield* readActiveId(runtimeDir)) ?? null;
  const save = () =>
    Effect.all([writeRecord(runtimeDir, record), writeActiveId(runtimeDir, activeId)], {
      discard: true,
    });
  const result = (active: FwaiActiveRuntime): FwaiRuntimeStartup => ({
    active,
    hotUpdates: { runtimeDir, rootPem, package: pkg, record },
  });

  // A new package (a full update, or a reinstall) drops every hot update made for the old one.
  if (!samePackage(record.package, pkg)) {
    record = emptyRecord(pkg);
    activeId = null;
    yield* save();
    return result(builtin("a new package was installed"));
  }
  if (record.pending !== null && record.pending.id !== activeId) {
    record = { ...record, pending: null };
    yield* writeRecord(runtimeDir, record);
  }

  const buildOf = Effect.fn("desktop.fwaiRuntimeBundle.buildOf")(function* (id: string) {
    const text = yield* readText(path.join(runtimeDir, id, HOT_UPDATE_RESPONSE_FILE));
    const checked =
      text === undefined
        ? undefined
        : checkSignedResponse(text, {
            rootPem,
            channel: HOT_UPDATE_CHANNEL,
            runtimeVersion: pkg.fingerprint,
          });
    const now = DateTime.formatIso(yield* DateTime.now);
    if (checked?.ok) {
      const { version, commit } = checked.manifest;
      return { id, version, commit, createdAt: now };
    }
    // Unsigned or unreadable: what its runtime manifest says, else the package's version and the id.
    const manifest = decodeManifest(
      yield* readText(path.join(runtimeDir, id, FWAI_DESKTOP_RUNTIME_MANIFEST_FILE)),
    );
    return Option.match(manifest, {
      onSome: ({ version, commit }) => ({ id, version, commit, createdAt: now }),
      onNone: () => ({ id, version: pkg.version, commit: id, createdAt: now }),
    });
  });
  /** `id` failed: never take it again, and fall back to the last confirmed update, if another. */
  const fail = Effect.fn("desktop.fwaiRuntimeBundle.fail")(function* (id: string, reason: string) {
    yield* Effect.logWarning("A hot update did not start; going back", { id, reason });
    const rolledBack = rollBackRecord(record, id, yield* buildOf(id));
    record = rolledBack.record;
    activeId = rolledBack.active;
    yield* save();
  });

  if (record.pending !== null && record.pending.launched && record.pending.id === activeId) {
    yield* fail(record.pending.id, "its first launch never finished");
  }

  // Once for the active update, again for the confirmed one it may fall back to.
  for (let attempt = 0; attempt < 2; attempt++) {
    const id = activeId;
    if (id === null) return result(builtin(NO_ACTIVE_BUNDLE));
    if (record.failed.includes(id)) {
      yield* fail(id, "it failed before");
      continue;
    }
    // Changing either setting relaunches the app, so this decision holds for the whole launch.
    if (!input.settings.localEnvironmentEnabled) {
      return result(builtin("the local environment is off"));
    }
    if (input.settings.wslOnly && input.settings.wslBackendEnabled) {
      return result(builtin("the WSL-only backend runs the packaged server"));
    }
    const root = path.join(runtimeDir, id);
    const manifest = Option.getOrUndefined(
      decodeManifest(yield* readText(path.join(root, FWAI_DESKTOP_RUNTIME_MANIFEST_FILE))),
    );
    if (manifest === undefined || manifest.fingerprint !== pkg.fingerprint) {
      yield* fail(id, "it is not for this package's runtime");
      continue;
    }
    const checked = yield* verifyInstalledBundle({
      root,
      id,
      rootPem,
      channel: HOT_UPDATE_CHANNEL,
      runtimeVersion: pkg.fingerprint,
    });
    let missing: string | undefined;
    for (const required of [
      FWAI_DESKTOP_RUNTIME_SERVER_ENTRY,
      path.join(FWAI_DESKTOP_RUNTIME_CLIENT_DIR, "index.html"),
    ]) {
      const exists = yield* fileSystem
        .exists(path.join(root, required))
        .pipe(Effect.orElseSucceed(() => false));
      if (!exists) missing ??= required;
    }
    if (!checked.ok || missing !== undefined) {
      yield* fail(id, checked.ok ? `${missing} is missing` : checked.reason);
      continue;
    }
    const pending = record.pending?.id === id;
    if (pending) {
      record = { ...record, pending: { id, launched: true } };
      yield* writeRecord(runtimeDir, record);
    }
    return result({ _tag: "Bundle", id, root, manifest, update: checked.manifest, pending });
  }
  return result(builtin(NO_ACTIVE_BUNDLE));
});

/**
 * Built before `DesktopApp.program` loads the settings, so this loads them itself, into the app's
 * one `DesktopAppSettings` (layers are shared by reference), and the decision sees saved values.
 */
export const layerWithRoot = (rootPem: string | undefined) =>
  Layer.effect(
    FwaiRuntimeBundle,
    Effect.gen(function* () {
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const config = yield* DesktopConfig.DesktopConfig;
      const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
      const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).load;
      const offReason = hotUpdateOffReason({
        isPackaged: environment.isPackaged,
        isDevelopment: environment.isDevelopment,
        rootPem,
        policy,
        disableAutoUpdate: config.disableAutoUpdate,
      });
      const startup = yield* resolveActiveRuntime(environment, {
        offReason,
        rootPem,
        settings,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not resolve the runtime bundle", cause).pipe(
            Effect.as<FwaiRuntimeStartup>({
              active: builtin("runtime bundle resolution failed"),
              hotUpdates: undefined,
            }),
          ),
        ),
      );
      const { active } = startup;
      yield* active._tag === "Bundle"
        ? Effect.logInfo("Loading the web client and local server from a hot update", {
            id: active.id,
            root: active.root,
            version: active.manifest.version,
            commit: active.manifest.commit,
            pending: active.pending,
          })
        : (active.reason === NO_ACTIVE_BUNDLE || startup.hotUpdates === undefined
            ? Effect.logDebug
            : Effect.logInfo)("Using the packaged web client and local server", {
            reason: active.reason,
          });
      return FwaiRuntimeBundle.of(startup);
    }),
  ).pipe(Layer.provide(DesktopAppSettings.layer));

export const layer = layerWithRoot(BUILT_IN_UPDATES_ROOT).pipe(
  Layer.provide(DesktopUpdatePolicy.layer.pipe(Layer.provide(DesktopManagedPolicy.layer))),
);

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
