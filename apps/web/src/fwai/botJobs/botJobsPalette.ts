// fwai: the command palette's way to fwai Bot's jobs, over the subagents' own entry.
import type { ScopedThreadRef } from "@t3tools/contracts";

import type { MessageResolver } from "../../i18n/messages";
import { isBotJobsWindow } from "./botJobsState";
import { BOT_JOBS_SURFACE } from "./botJobsSurface";

export const paletteEntry = (threadRef: ScopedThreadRef, resolve: MessageResolver) =>
  isBotJobsWindow(threadRef) && {
    title: resolve(BOT_JOBS_SURFACE),
    searchTerms: ["workbench", "jobs", "tasks", "fwai bot", "panel"],
    disabled: false,
  };
