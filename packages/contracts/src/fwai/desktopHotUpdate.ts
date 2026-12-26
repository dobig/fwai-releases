import * as Schema from "effect/Schema";

import type { DesktopUpdateState } from "../ipc.ts";

/**
 * Desktop hot updates as the renderer sees them: the web client and local server this
 * launch runs, and the one the next launch will run. Only the desktop's own window gets this;
 * remote clients and collaborators never do.
 */
export const FwaiDesktopHotUpdateBuild = Schema.Struct({
  /** The full release version; the local server reports it. */
  version: Schema.String,
  commit: Schema.String,
  /** When the update was published; null for what the package ships. */
  createdAt: Schema.NullOr(Schema.String),
  builtin: Schema.Boolean,
});
export type FwaiDesktopHotUpdateBuild = typeof FwaiDesktopHotUpdateBuild.Type;

export const FwaiDesktopHotUpdateStatus = Schema.Literals([
  "idle",
  "checking",
  "available",
  "downloading",
  "ready",
  "error",
]);
export type FwaiDesktopHotUpdateStatus = typeof FwaiDesktopHotUpdateStatus.Type;

export const FwaiDesktopHotUpdateState = Schema.Struct({
  enabled: Schema.Boolean,
  status: FwaiDesktopHotUpdateStatus,
  running: FwaiDesktopHotUpdateBuild,
  /** Offered (`available`), downloading, or installed for the next launch (`ready`). */
  next: Schema.NullOr(FwaiDesktopHotUpdateBuild),
  downloadPercent: Schema.NullOr(Schema.Number),
  /** The update that failed to start, after which this app went back to an earlier one. */
  rolledBack: Schema.NullOr(FwaiDesktopHotUpdateBuild),
});
export type FwaiDesktopHotUpdateState = typeof FwaiDesktopHotUpdateState.Type;

/** `fwaiHotUpdate` on the desktop bridge; absent on builds without hot updates. */
export interface FwaiDesktopHotUpdateBridge {
  getState: () => Promise<FwaiDesktopHotUpdateState | null>;
  onState: (listener: (state: FwaiDesktopHotUpdateState) => void) => () => void;
  /** The web client started; a new update counts as working once its server is ready too. */
  confirmLoaded: () => Promise<void>;
}

/** The full update has something of its own to show, which comes before any hot update. */
export function fwaiDesktopFullUpdateOffered(state: DesktopUpdateState): boolean {
  return (
    state.availableVersion !== null ||
    state.downloadedVersion !== null ||
    state.status === "available" ||
    state.status === "manual" ||
    state.status === "downloading" ||
    state.status === "downloaded"
  );
}

/**
 * The update state the existing update button, card and settings row show: a hot update takes
 * the full update's place (download, then "restart to update") only while the full update offers
 * nothing.
 */
export function withFwaiDesktopHotUpdate(
  full: DesktopUpdateState,
  hot: FwaiDesktopHotUpdateState | null | undefined,
): DesktopUpdateState {
  if (!hot?.enabled || fwaiDesktopFullUpdateOffered(full)) return full;
  // A build without a full update feed (staging, local) still checks for hot updates.
  const usable: DesktopUpdateState =
    full.status === "disabled"
      ? {
          ...full,
          enabled: true,
          status: hot.status === "checking" || hot.status === "error" ? hot.status : "idle",
          message: null,
          errorContext: hot.status === "error" ? "check" : null,
          canRetry: hot.status === "error",
        }
      : full;
  if (hot.next === null) return usable;
  const offer = {
    ...full,
    enabled: true,
    availableVersion: hot.next.version,
    releaseNotes: [],
    omittedReleaseCount: 0,
    message: null,
    errorContext: null,
    canRetry: false,
  } satisfies DesktopUpdateState;
  switch (hot.status) {
    case "ready":
      return {
        ...offer,
        status: "downloaded",
        downloadedVersion: hot.next.version,
        downloadPercent: 100,
      };
    case "downloading":
      return { ...offer, status: "downloading", downloadPercent: hot.downloadPercent };
    case "available":
      return { ...offer, status: "available", downloadPercent: null };
    default:
      return usable;
  }
}
