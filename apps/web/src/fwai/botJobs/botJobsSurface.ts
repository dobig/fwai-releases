// fwai: in fwai Bot's window the right panel's subagents tab holds the jobs: the workbench, as the
// card with today's is.
import { JOB_COPY } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";

import type { MessageResolver } from "../../i18n/messages";
import type { RightPanelSurface } from "../../rightPanelStore";

export const BOT_JOBS_SURFACE = JOB_COPY.workbench;
/** What the panel's + menu and its empty page say instead of the subagents. */
export const MENU_ENTRY = { label: BOT_JOBS_SURFACE };

type SurfaceTitle<Sessions, Terminals> = (
  surface: RightPanelSurface,
  sessions: Sessions,
  terminals: Terminals,
  resolve: MessageResolver,
) => string;

/** The panel's own names for its tabs, with the jobs' in fwai Bot's window. */
export const surfaceTitleWithJobs =
  <Sessions, Terminals>(
    botJobs: boolean | undefined,
    titleOf: SurfaceTitle<Sessions, Terminals>,
  ): SurfaceTitle<Sessions, Terminals> =>
  (surface, sessions, terminals, resolve) =>
    botJobs === true && surface.kind === "subagents"
      ? resolve(BOT_JOBS_SURFACE)
      : titleOf(surface, sessions, terminals, resolve);
