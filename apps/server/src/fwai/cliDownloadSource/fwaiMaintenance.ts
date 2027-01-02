import * as FwaiProject from "@t3tools/provider-core/server/fwai/fwaiProjectLocalInstall";
import type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenance";
import {
  type FwaiCliDownloadSourceKind,
  type FwaiMirroredCliDriver,
  FWAI_NPM_MIRROR_REGISTRY,
  fwaiMirrorLatestVersionUrl,
} from "@t3tools/shared/fwaiCliDownloadSource";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  fwaiProjectUpdateFailureMessage,
  makeFwaiProjectLocalUpdater,
} from "../providerMaintenance/fwaiProjectLocalUpdate.ts";
import { FwaiCliDownloadSource, type FwaiCliDownloadSourceShape } from "./FwaiCliDownloadSource.ts";
import { fwaiMirrorScript } from "./fwaiVendorScript.ts";

/** The runner's failure message for an update; project updates add how they were put back. */
export const fwaiUpdateFailureMessage = fwaiProjectUpdateFailureMessage;

const REGISTRY_FLAG = `--registry=${FWAI_NPM_MIRROR_REGISTRY}`;

interface CommandSource {
  readonly source: FwaiCliDownloadSourceKind;
  /** The same update from the other source. */
  readonly other: ProviderMaintenanceCommandAction;
}

// The updates this module handed out, so a failed one can be run again from the other source.
// Keyed by identity: the runner runs the very action the capabilities carried.
const commandSources = new WeakMap<ProviderMaintenanceCommandAction, CommandSource>();
// npm packages whose updates this module handed out. A targeted update (a chosen version) is a
// copy of the handed-out action, so it is recognised by package instead of by identity.
const npmPackages = new Set<string>();

const isNative = (driver: FwaiMirroredCliDriver, update: ProviderMaintenanceCommandAction) =>
  update.lockKey === `${driver}-native`;
const isNpmGlobal = (update: ProviderMaintenanceCommandAction) =>
  update.lockKey.startsWith("npm-global:");

function mirrorNativeUpdate(
  driver: FwaiMirroredCliDriver,
  update: ProviderMaintenanceCommandAction,
  platform: NodeJS.Platform,
  mirrorBase: string,
): ProviderMaintenanceCommandAction {
  const script = fwaiMirrorScript(driver, platform, mirrorBase);
  return {
    command: script.args.at(-1) ?? script.command,
    executable: script.command,
    args: script.args,
    lockKey: update.lockKey,
    // Codex's script installs into the CODEX_HOME `codex update` was given.
    ...(update.env ? { env: update.env } : {}),
  };
}

const mirrorNpmUpdate = (update: ProviderMaintenanceCommandAction) => ({
  ...update,
  command: `${update.command} ${REGISTRY_FLAG}`,
  args: [...update.args, REGISTRY_FLAG],
});

const officialNpmUpdate = (update: ProviderMaintenanceCommandAction) => ({
  ...update,
  command: update.command.replace(` ${REGISTRY_FLAG}`, ""),
  args: update.args.filter((arg) => arg !== REGISTRY_FLAG),
});

function sourceOfCommand(command: ProviderMaintenanceCommandAction): CommandSource | undefined {
  const handedOut = commandSources.get(command);
  if (handedOut !== undefined || !isNpmGlobal(command)) return handedOut;
  const ours = command.args.some((arg) =>
    [...npmPackages].some((name) => arg === name || arg.startsWith(`${name}@`)),
  );
  if (!ours) return undefined;
  return command.args.includes(REGISTRY_FLAG)
    ? { source: "mirror", other: officialNpmUpdate(command) }
    : { source: "official", other: mirrorNpmUpdate(command) };
}

/**
 * The capabilities for the chosen source. Official, or not known yet, leaves them as upstream
 * resolved them. The mirror reinstalls a native CLI with its script instead of `claude update` /
 * `codex update`, points npm at npmmirror, and reads the newest version from the same place.
 */
function withFwaiCliDownloadSource(
  driver: FwaiMirroredCliDriver,
  capabilities: ProviderMaintenanceCapabilities,
  source: Option.Option<FwaiCliDownloadSourceKind>,
  service: FwaiCliDownloadSourceShape,
  platform: NodeJS.Platform,
): ProviderMaintenanceCapabilities {
  const update = capabilities.update;
  if (update === null) return capabilities;
  if (update.fwaiProject) return withProjectDownloadSource(capabilities, update, source);
  const native = isNative(driver, update);
  if (!native && !isNpmGlobal(update)) return capabilities;
  const other = native
    ? mirrorNativeUpdate(driver, update, platform, service.mirrorBase)
    : mirrorNpmUpdate(update);
  if (!native && capabilities.packageName) npmPackages.add(capabilities.packageName);
  if (Option.getOrElse(source, () => "official") === "official") {
    commandSources.set(update, { source: "official", other });
    return capabilities;
  }
  commandSources.set(other, { source: "mirror", other: update });
  const packageName = capabilities.packageName;
  return {
    ...capabilities,
    update: other,
    latestVersion: null,
    ...(native
      ? {
          latestVersionCacheKey: fwaiMirrorLatestVersionUrl(driver, service.mirrorBase),
          lookupLatestVersion: service.mirrorLatestVersion(driver),
        }
      : packageName
        ? {
            latestVersionCacheKey: ["npmmirror", update.lockKey, packageName].join("\0"),
            lookupLatestVersion: service.npmMirrorLatestVersion(packageName),
          }
        : {}),
  };
}

// Project packages whose updates this module handed out; only those switch source on failure.
const projectPackages = new Set<string>();

/**
 * A project install keeps its own registry config; the mirror is passed to the package manager
 * for this command only, and the version check asks the same registry.
 */
function withProjectDownloadSource(
  capabilities: ProviderMaintenanceCapabilities,
  update: ProviderMaintenanceCommandAction,
  source: Option.Option<FwaiCliDownloadSourceKind>,
): ProviderMaintenanceCapabilities {
  const install = update.fwaiProject;
  if (!install?.mirrorable) return capabilities;
  projectPackages.add(install.packageName);
  if (Option.getOrElse(source, () => "official") === "official") return capabilities;
  return {
    ...capabilities,
    update: FwaiProject.withRegistry(update, FWAI_NPM_MIRROR_REGISTRY),
    latestVersion: null,
    latestVersionCacheKey: ["npmmirror", update.lockKey, install.packageName].join("\0"),
    lookupLatestVersion: install.latestVersion(FWAI_NPM_MIRROR_REGISTRY),
  };
}

/** A driver's hook: applies the server's download source to each maintenance resolution. */
export const fwaiCliDownloadSourceFor = Effect.fn("fwaiCliDownloadSourceFor")(function* (
  driver: FwaiMirroredCliDriver,
) {
  const service = yield* Effect.serviceOption(FwaiCliDownloadSource);
  const platform = yield* HostProcess.Platform;
  return (capabilities: ProviderMaintenanceCapabilities) =>
    Option.match(service, {
      onNone: () => Effect.succeed(capabilities),
      onSome: (sourced) =>
        sourced.current.pipe(
          Effect.map((source) =>
            withFwaiCliDownloadSource(driver, capabilities, source, sourced, platform),
          ),
        ),
    });
});

/**
 * The runner's hook: a failed update measures the sources again, and when the answer changed runs
 * the same update from the other source once.
 */
export const fwaiRetryingUpdateCommand = <A extends { readonly exitCode: number | null }, E>(
  run: (
    command: ProviderMaintenanceCommandAction,
    onProgress: (line: string) => Effect.Effect<void>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.all([Effect.serviceOption(FwaiCliDownloadSource), makeFwaiProjectLocalUpdater]).pipe(
    Effect.map(
      ([service, projectUpdater]) =>
        (
          command: ProviderMaintenanceCommandAction,
          onProgress: (line: string) => Effect.Effect<void>,
        ): Effect.Effect<A, E> =>
          Effect.gen(function* () {
            const install = command.fwaiProject;
            if (install && Option.isSome(projectUpdater)) {
              const { attempt } = projectUpdater.value;
              const first = yield* attempt({ ...command, fwaiProject: install }, run, onProgress);
              // The failed run is undone first, so the other source starts from the same project.
              if (
                !first.retryable ||
                Option.isNone(service) ||
                !projectPackages.has(install.packageName)
              ) {
                return first.result;
              }
              const used = install.registry ? "mirror" : "official";
              const next = yield* service.value.reprobe(used);
              if (next === used) return first.result;
              const other = FwaiProject.withRegistry(
                command,
                next === "mirror" ? FWAI_NPM_MIRROR_REGISTRY : null,
              );
              if (other === command) return first.result;
              yield* Effect.logInfo("Updating the project again from the other download source", {
                from: used,
                to: next,
              });
              return (yield* attempt(
                { ...other, fwaiProject: other.fwaiProject ?? install },
                run,
                onProgress,
              )).result;
            }
            const result = yield* run(command, onProgress);
            const used = sourceOfCommand(command);
            if (result.exitCode === 0 || used === undefined || Option.isNone(service)) {
              return result;
            }
            const next = yield* service.value.reprobe(used.source);
            if (next === used.source) return result;
            yield* Effect.logInfo("Updating again from the other CLI download source", {
              from: used.source,
              to: next,
            });
            return yield* run(used.other, onProgress);
          }),
    ),
  );
