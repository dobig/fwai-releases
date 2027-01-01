// fwai: what fwai Bot's window shows, on the web and desktop.
import { createBotWindowAtoms } from "@t3tools/client-runtime/state/fwai-bot-window";

import { environmentThreadDetails } from "../../state/threads";
import { botJobs } from "./botJobsState";

export const botWindow = createBotWindowAtoms({
  isWindow: botJobs.isWindow,
  threads: () => ({
    ...environmentThreadDetails,
    rowsAtom: environmentThreadDetails.timelineVisibleTurnItemsAtom,
  }),
});
