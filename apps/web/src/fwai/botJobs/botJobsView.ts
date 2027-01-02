// fwai: what of fwai Bot's jobs is open: the job shown in full, and where the panel stands.
import type { FwaiJobFilter, FwaiJobGroupKey } from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import type { EnvironmentId, FwaiJobId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";

interface BotJobsView {
  readonly open: { readonly environmentId: EnvironmentId; readonly job: FwaiJobId } | null;
  readonly filter: FwaiJobFilter | null;
  /** The group the panel was opened for; `visit` tells one opening from the next. */
  readonly stop: { readonly group: FwaiJobGroupKey; readonly visit: number } | null;
}

export const useBotJobsView = create<BotJobsView>(() => ({
  open: null,
  filter: null,
  stop: null,
}));

export const closeJob = () => useBotJobsView.setState({ open: null });
/** Another filter is another list, read from its top. */
export const filterJobs = (filter: FwaiJobFilter | null) =>
  useBotJobsView.setState({ filter, stop: null });

/** Opens the panel of all jobs where one of the card's groups begins. */
export function openJobsPanel(windowRef: ScopedThreadRef, group: FwaiJobGroupKey) {
  useBotJobsView.setState(({ stop }) => ({
    filter: null,
    stop: { group, visit: (stop?.visit ?? 0) + 1 },
  }));
  useRightPanelStore.getState().open(windowRef, "subagents");
}

/**
 * The panel of all jobs, opened for one of the card's groups. Asked again while it stands there it
 * closes, as the subagents button does; from another group it only moves.
 */
export function useJobsPanel(windowRef: ScopedThreadRef, group: FwaiJobGroupKey) {
  const view = useOwnerWindow();
  const stopped = useBotJobsView((state) => state.stop?.group === group);
  const shown = useRightPanelStore((state) => {
    const panel = selectThreadRightPanelState(state.byThreadKey, rightPanelHostRef(windowRef));
    return panel.isOpen && panel.activeSurfaceId === "subagents";
  });
  const open = shown && stopped;
  const toggle = () => {
    if (!open) return openJobsPanel(windowRef, group);
    const panels = useRightPanelStore.getState();
    panels.setMaximized(rightPanelHostRef(windowRef), false);
    panels.close(windowRef);
    requestWorkspaceFocus(
      {
        area: "details",
        selector: `[data-thread-details-panel="inline"] [data-bot-jobs-open="${group}"]`,
      },
      view.document,
    );
  };
  return { open, toggle };
}
