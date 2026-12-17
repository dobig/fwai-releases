// fwai: which computer a cloud environment's turn runs local commands on. Phones and the
// web pick one of the account's desktops; a desktop always names itself.
import {
  type EnvironmentId,
  type FwaiKnownLocalDevice,
  type FwaiLocalDeviceId,
  type FwaiLocalDeviceState,
  type FwaiLocalDevicesSnapshot,
  type FwaiLocalPlatform,
  type FwaiLocalSyncedFolder,
  WS_METHODS,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-i18n";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

export {
  fwaiLocalTargetFor,
  setFwaiLocalTarget,
  type FwaiLocalTargetSelection,
} from "../operations/fwaiLocalTarget.ts";

export function createFwaiLocalTargetAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    /** The environment's computers and whether it is a cloud environment at all. */
    devices: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:fwai-local-exec:devices",
      tag: WS_METHODS.localExecDevicesSubscribe,
    }),
    /** A desktop's own computer, from its local environment. */
    localDevice: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:fwai-local-exec:local-device",
      tag: WS_METHODS.localDeviceSubscribe,
    }),
  };
}

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

/**
 * The folder a turn starts in: the thread's worktree, else its project's root. A thread about to
 * get a new worktree has none yet, and a worktree is never a synced folder.
 */
export function fwaiThreadLocalCwd(input: {
  readonly workspaceRoot: string | null | undefined;
  readonly worktreePath: string | null | undefined;
  readonly newWorktree: boolean;
}): string | null {
  if (input.worktreePath) return input.worktreePath;
  if (input.newWorktree) return null;
  return input.workspaceRoot ?? null;
}

/** The computer keeps `cwd` in step: one of its synced folders holds it (as the server decides). */
export function fwaiCwdSyncedOn(
  cwd: string | null,
  folders: ReadonlyArray<FwaiLocalSyncedFolder>,
): boolean {
  if (cwd === null) return false;
  const target = trimSlash(cwd);
  return folders.some((folder) => {
    const root = trimSlash(folder.remotePath);
    return target === root || target.startsWith(`${root}/`);
  });
}

export interface FwaiLocalTargetOption {
  readonly deviceId: FwaiLocalDeviceId;
  readonly name: string;
  readonly platform: FwaiLocalPlatform;
  readonly synced: boolean;
}

/** Why no computer can run the commands. */
export type FwaiLocalTargetUnavailable = "never-installed" | "all-offline" | "all-disabled";

export interface FwaiLocalTargetChoices {
  /** Online computers that allow commands; those syncing the thread's folder first. */
  readonly options: ReadonlyArray<FwaiLocalTargetOption>;
  readonly unavailable: FwaiLocalTargetUnavailable | null;
}

/** The client's own name for an environment it knows, as its environment list shows it. */
export type FwaiEnvironmentLabelLookup = (
  environmentId: EnvironmentId,
) => string | null | undefined;

/**
 * A computer is named like its local environment: as this client names that environment when it
 * knows it, else as the computer reported it.
 */
export function fwaiLocalDeviceName(
  device: Pick<FwaiKnownLocalDevice, "name" | "environmentId">,
  environmentLabel?: FwaiEnvironmentLabelLookup,
): string {
  const known =
    device.environmentId === undefined ? null : environmentLabel?.(device.environmentId)?.trim();
  return known || device.name;
}

export function fwaiLocalTargetChoices(
  devices: ReadonlyArray<FwaiKnownLocalDevice>,
  cwd: string | null,
  environmentLabel?: FwaiEnvironmentLabelLookup,
): FwaiLocalTargetChoices {
  const online = devices.filter((device) => device.online);
  const options = online
    .filter((device) => device.status.enabled)
    .map((device) => ({
      deviceId: device.deviceId,
      name: fwaiLocalDeviceName(device, environmentLabel),
      platform: device.platform,
      synced: fwaiCwdSyncedOn(cwd, device.status.syncedFolders),
    }))
    .sort(
      (left, right) =>
        Number(right.synced) - Number(left.synced) || left.name.localeCompare(right.name),
    );
  return {
    options,
    unavailable:
      options.length > 0
        ? null
        : devices.length === 0
          ? "never-installed"
          : online.length === 0
            ? "all-offline"
            : "all-disabled",
  };
}

/** The user's pick, else the thread's remembered computer, else the first (synced first). */
export function fwaiDefaultLocalTarget(
  options: ReadonlyArray<FwaiLocalTargetOption>,
  preferred: {
    readonly picked: FwaiLocalDeviceId | null;
    readonly remembered: FwaiLocalDeviceId | null;
  },
): FwaiLocalTargetOption | null {
  const find = (deviceId: FwaiLocalDeviceId | null) =>
    deviceId === null ? undefined : options.find((option) => option.deviceId === deviceId);
  return find(preferred.picked) ?? find(preferred.remembered) ?? options[0] ?? null;
}

/** What a desktop says about running a cloud thread's commands on itself. */
export type FwaiDesktopLocalTarget =
  | { readonly type: "loading" }
  /** No local environment runs, so nothing here can run commands. */
  | { readonly type: "no-local-environment" }
  | { readonly type: "ready"; readonly deviceId: FwaiLocalDeviceId }
  | { readonly type: "disabled"; readonly deviceId: FwaiLocalDeviceId }
  | { readonly type: "not-connected"; readonly deviceId: FwaiLocalDeviceId };

export function fwaiDesktopLocalTarget(
  state: FwaiLocalDeviceState | null | undefined,
  cloudEnvironmentId: EnvironmentId,
): FwaiDesktopLocalTarget {
  if (state === undefined) return { type: "loading" };
  if (state === null) return { type: "no-local-environment" };
  const deviceId = state.device.deviceId;
  if (!state.status.enabled) return { type: "disabled", deviceId };
  const { connection } = state;
  return connection.status === "connected" && connection.environmentId === cloudEnvironmentId
    ? { type: "ready", deviceId }
    : { type: "not-connected", deviceId };
}

/** A cloud environment's device list, or null where the environment is not one. */
export function fwaiCloudDevices(
  snapshot: FwaiLocalDevicesSnapshot | null | undefined,
): ReadonlyArray<FwaiKnownLocalDevice> | null {
  return snapshot?.cloud === true ? snapshot.devices : null;
}

export function fwaiLocalTargetUnavailableText(
  reason: FwaiLocalTargetUnavailable,
  resolve: M = mSource,
): string {
  switch (reason) {
    case "never-installed":
      return resolve(msg("Install fwai on a computer to run local commands there."));
    case "all-offline":
      return resolve(msg("No computer is online to run local commands."));
    case "all-disabled":
      return resolve(msg("Every online computer has turned off commands from the cloud."));
  }
}

export function fwaiDesktopLocalTargetText(
  target: Exclude<FwaiDesktopLocalTarget, { readonly type: "loading" }>,
  resolve: M = mSource,
): string {
  switch (target.type) {
    case "ready":
      return resolve(msg("Local commands will run on this computer."));
    case "disabled":
      return resolve(
        msg("This computer has turned off commands from the cloud, so local commands will fail."),
      );
    case "not-connected":
      return resolve(
        msg(
          "This computer is not connected to the cloud environment, so local commands will fail.",
        ),
      );
    case "no-local-environment":
      return resolve(
        msg("The local environment is off, so local commands cannot run on this computer."),
      );
  }
}

export function fwaiLocalTargetOptionText(
  option: FwaiLocalTargetOption,
  resolve: M = mSource,
): string {
  return option.synced
    ? resolve(msg({ context: "a computer keeps this project's files in step" })`Synced`)
    : resolve(msg("Not synced to this project"));
}

export function fwaiLocalTargetLabel(name: string, resolve: M = mSource): string {
  return resolve(msg`Local commands: ${{ name }}`);
}
