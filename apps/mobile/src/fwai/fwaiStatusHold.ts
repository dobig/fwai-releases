import {
  FWAI_CACHED_SYNC_STATUS_MIN_SHOWN_MS,
  fwaiCachedSyncStatus,
} from "@t3tools/client-runtime/state/workspace";
import { useState } from "react";

import type { WorkspaceConnectionStatusPresentation } from "../features/home/workspace-connection-status";
import { useDeadlinePassed } from "../lib/clock";
import type { WorkspaceState } from "../state/workspaceModel";

/**
 * `status`, or for a moment after it ends, the cached sync status that showed last: once shown,
 * that status stays `FWAI_CACHED_SYNC_STATUS_MIN_SHOWN_MS`, so it never flashes for a frame. Any
 * other status waiting to show ends the hold, so offline and errors never sit behind it.
 */
export function useFwaiMinimumShownStatus<
  T extends { readonly label: string; readonly fadeIn: boolean },
>(
  status: T | null,
  state: WorkspaceState,
  presentation: WorkspaceConnectionStatusPresentation | null,
  fadeInMs: number,
): T | null {
  const cachedSync = fwaiCachedSyncStatus(state, presentation);
  const [hold, setHold] = useState<{ readonly status: T; readonly shownAt: number } | null>(null);
  const holdPassed = useDeadlinePassed(
    hold === null ? null : hold.shownAt + FWAI_CACHED_SYNC_STATUS_MIN_SHOWN_MS,
  );
  const fadeEnded = useDeadlinePassed(hold === null ? null : hold.shownAt + fadeInMs);
  const keeps =
    hold !== null &&
    !holdPassed &&
    (presentation === null || (cachedSync && presentation.label === hold.status.label));
  if (status !== null && cachedSync) {
    if (hold?.status.label !== status.label) {
      // The clock is read in the updater: the compiler would cache a bare `Date.now()` in render.
      setHold(() => ({ status, shownAt: Date.now() }));
    }
  } else if (hold !== null && (status !== null || !keeps)) {
    setHold(null);
  }
  if (status !== null) return status;
  return hold !== null && keeps
    ? { ...hold.status, fadeIn: hold.status.fadeIn && !fadeEnded }
    : null;
}
