import type { WorkspaceConnectionStatusPresentation, WorkspaceState } from "../workspace.ts";

/**
 * With rows on screen, a sync or reconnect status shows only once it lasts this long. It ends
 * clear of the supervisor's 3 s quick probe timeout, which ends a silent LAN machine's status.
 */
const FWAI_CACHED_SYNC_STATUS_DELAY_MS = 3_500;

/**
 * Once shown over cached rows, a sync or reconnect status stays at least this long. A machine that
 * stopped answering ends its status after a chain of timeouts that can end just after the delay,
 * and the status would flash for a frame.
 */
export const FWAI_CACHED_SYNC_STATUS_MIN_SHOWN_MS = 1_000;

/**
 * A status whose label says syncing or reconnecting, as `workspaceConnectionStatusLabel` picks
 * them, while rows from the device cache are on screen and the network is up.
 */
export function fwaiCachedSyncStatus(
  state: WorkspaceState,
  presentation: WorkspaceConnectionStatusPresentation | null,
): boolean {
  if (presentation === null) return false;
  const syncing =
    presentation.syncing ||
    state.connectingEnvironments.length > 0 ||
    (state.hasReadyEnvironment && state.hasSyncingConnectedEnvironment) ||
    (state.connectionError === null && state.hasPendingShellSnapshot);
  return syncing && state.hasLoadedShellSnapshot && state.networkStatus !== "offline";
}

/**
 * How long a header waits, from `timing.since`, before it shows `presentation`. A cached sync
 * status waits 3.5 s, counted again from `timing.resumedAt` when the app came back after the
 * status began. Without rows, and for offline and error statuses, it is `delayMs`, except
 * syncing, whose set is already delayed.
 */
export function fwaiStatusDelayMs(
  state: WorkspaceState,
  presentation: WorkspaceConnectionStatusPresentation | null,
  delayMs: number,
  timing?: { readonly since: number | null; readonly resumedAt: number | null },
): number {
  if (presentation === null) return delayMs;
  if (fwaiCachedSyncStatus(state, presentation)) {
    const since = timing?.since ?? null;
    const resumedAt = timing?.resumedAt ?? null;
    return since !== null && resumedAt !== null && resumedAt > since
      ? resumedAt - since + FWAI_CACHED_SYNC_STATUS_DELAY_MS
      : FWAI_CACHED_SYNC_STATUS_DELAY_MS;
  }
  return presentation.syncing ? 0 : delayMs;
}
