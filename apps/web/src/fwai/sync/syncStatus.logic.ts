import type {
  EnvironmentId,
  FwaiSyncBinding,
  FwaiSyncBindingStatus,
  FwaiSyncBindingSummary,
  FwaiSyncBindingView,
  FwaiSyncEvent,
} from "@t3tools/contracts";

/**
 * What the small sync marker says, most urgent first. A desktop holding the binding knows all of
 * them; a client without the bridge knows only `desktop-offline`, `unconfirmed`, `conflicts` and
 * `synced` from what the environment heard last.
 */
export type SyncBadge =
  | { readonly kind: "error" }
  | { readonly kind: "deletions"; readonly count: number }
  | { readonly kind: "conflicts"; readonly count: number }
  | { readonly kind: "paused" }
  | { readonly kind: "git" }
  | { readonly kind: "reconnecting" }
  | { readonly kind: "initial-upload"; readonly percent: number }
  | { readonly kind: "pending"; readonly count: number }
  | { readonly kind: "syncing" }
  | { readonly kind: "synced" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "desktop-offline"; readonly lastSeenAt: string }
  | { readonly kind: "unconfirmed" };

export type SyncBadgeKind = SyncBadge["kind"];

export type SyncBadgeTone = "success" | "info" | "warning" | "error" | "muted";

export const SYNC_BADGE_TONE: Record<SyncBadgeKind, SyncBadgeTone> = {
  error: "error",
  deletions: "warning",
  conflicts: "warning",
  paused: "muted",
  git: "muted",
  reconnecting: "warning",
  "initial-upload": "info",
  pending: "info",
  syncing: "info",
  synced: "success",
  unavailable: "muted",
  "desktop-offline": "muted",
  unconfirmed: "warning",
};

function initialUploadPercent(status: FwaiSyncBindingStatus): number {
  const upload = status.initialUpload;
  if (upload === null) return 0;
  if (upload.totalBytes !== null && upload.totalBytes > 0) {
    return Math.min(99, Math.floor((upload.receivedBytes / upload.totalBytes) * 100));
  }
  if (upload.expectedFiles > 0) {
    return Math.min(99, Math.floor((upload.receivedFiles / upload.expectedFiles) * 100));
  }
  return 0;
}

export function syncBadgeOf(view: FwaiSyncBindingView): SyncBadge {
  const { status } = view;
  if (status.state === "unavailable") return { kind: "unavailable" };
  if (status.state === "error") return { kind: "error" };
  if (status.hold?.reason === "deletions") {
    return { kind: "deletions", count: status.hold.pending.deletions };
  }
  if (status.conflicts.length > 0) return { kind: "conflicts", count: status.conflicts.length };
  if (status.hold?.reason === "git-local" || status.hold?.reason === "git-cloud") {
    return { kind: "git" };
  }
  if (status.state === "paused" || view.binding.paused) return { kind: "paused" };
  if (status.state === "reconnecting") return { kind: "reconnecting" };
  if (status.state === "initial-upload") {
    return { kind: "initial-upload", percent: initialUploadPercent(status) };
  }
  if (status.state === "syncing" || status.state === "starting") {
    return status.pendingFiles !== null && status.pendingFiles > 0
      ? { kind: "pending", count: status.pendingFiles }
      : { kind: "syncing" };
  }
  return { kind: "synced" };
}

/** What the environment knows; `online` with a confirmed last flush reads as synced. */
export function summaryBadgeOf(summary: FwaiSyncBindingSummary): SyncBadge {
  if (!summary.online) return { kind: "desktop-offline", lastSeenAt: summary.lastSeenAt };
  const flush = summary.lastFlush;
  if (flush !== null && flush.conflicts > 0) return { kind: "conflicts", count: flush.conflicts };
  if (flush !== null && flush.outcome !== "flushed") return { kind: "unconfirmed" };
  return { kind: "synced" };
}

/** A project as the sidebar and settings know it: one checkout in one environment. */
export interface SyncProjectRef {
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly workspaceRoot: string;
}

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/u, "") : path);

/**
 * A binding belongs to a project when it is the cloud project it syncs into, or the folder on
 * this computer it syncs from (a project of `localEnvironmentId` at the same path).
 */
export function bindingMatchesProject(
  binding: Pick<FwaiSyncBinding, "environmentId" | "remoteProjectId" | "remotePath" | "localPath">,
  project: SyncProjectRef,
  localEnvironmentId: EnvironmentId | null,
): boolean {
  if (project.environmentId === binding.environmentId) {
    return binding.remoteProjectId !== undefined
      ? binding.remoteProjectId === project.id
      : trimSlash(binding.remotePath) === trimSlash(project.workspaceRoot);
  }
  return (
    localEnvironmentId !== null &&
    project.environmentId === localEnvironmentId &&
    trimSlash(binding.localPath) === trimSlash(project.workspaceRoot)
  );
}

export function summaryMatchesProject(
  summary: FwaiSyncBindingSummary,
  project: SyncProjectRef,
): boolean {
  return summary.remoteProjectId !== undefined
    ? summary.remoteProjectId === project.id
    : trimSlash(summary.remotePath) === trimSlash(project.workspaceRoot);
}

/** The most urgent of several bindings, e.g. a project group with checkouts on two machines. */
export function mostUrgentBadge(badges: ReadonlyArray<SyncBadge>): SyncBadge | null {
  const order = Object.keys(SYNC_BADGE_TONE) as SyncBadgeKind[];
  let best: SyncBadge | null = null;
  for (const badge of badges) {
    if (best === null || order.indexOf(badge.kind) < order.indexOf(best.kind)) best = badge;
  }
  return best;
}

/** Conflicts the desktop settled (cloud kept, local copy saved) and git divergence it kept. */
export type SyncConflictEvent = Extract<
  FwaiSyncEvent,
  { readonly type: "conflict-resolved" | "git-diverged" }
>;

export function conflictEvents(
  events: ReadonlyArray<FwaiSyncEvent>,
  bindingId: string,
): ReadonlyArray<SyncConflictEvent> {
  return events
    .filter(
      (event): event is SyncConflictEvent =>
        event.bindingId === bindingId &&
        (event.type === "conflict-resolved" || event.type === "git-diverged"),
    )
    .toReversed();
}

export function joinPath(root: string, relative: string): string {
  return `${trimSlash(root)}/${relative.replace(/^\/+/u, "")}`;
}

/** `/workspace/<folder name>` style default for a new cloud project; the name is sanitized. */
export function defaultRemotePath(cloudRoot: string, localPath: string): string {
  const name =
    trimSlash(localPath)
      .split(/[\\/]/u)
      .pop()
      ?.replace(/[^\w.-]+/gu, "-") || "project";
  return joinPath(cloudRoot, name);
}

/** Upload limit presets in bytes per second; null is no limit. */
export const UPLOAD_LIMIT_PRESETS: ReadonlyArray<number | null> = [
  null,
  256 * 1024,
  1024 * 1024,
  5 * 1024 * 1024,
  20 * 1024 * 1024,
];

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}
