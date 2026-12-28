import { useAtomValue } from "@effect/atom-react";
import { fwaiStatusDelayMs } from "@t3tools/client-runtime/state/workspace";
import { useState } from "react";

import { foregroundReturnsAtom } from "../state/threads";
import type { WorkspaceState } from "../state/workspaceModel";
import type { WorkspaceConnectionStatusPresentation } from "../features/home/workspace-connection-status";

/** `fwaiStatusDelayMs`, whose cached-sync wait starts again each time the app comes back. */
export function useFwaiStatusDelayMs(
  state: WorkspaceState,
  presentation: WorkspaceConnectionStatusPresentation | null,
  delayMs: number,
  since: number | null,
): number {
  const returns = useAtomValue(foregroundReturnsAtom);
  const [resumed, setResumed] = useState<{ returns: number; at: number | null }>(() => ({
    returns,
    at: null,
  }));
  if (resumed.returns !== returns) {
    // oxlint-disable-next-line react/purity -- Reads the clock only in the render-phase adjustment that runs when the app comes back.
    setResumed({ returns, at: Date.now() });
  }
  return fwaiStatusDelayMs(state, presentation, delayMs, { since, resumedAt: resumed.at });
}
