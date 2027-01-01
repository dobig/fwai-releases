// fwai: the steps of the tour of fwai Bot's window: what each says, what it lights up, what the
// user presses in it, and how to bring it back.
import { EXAMPLE_JOB } from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import { FWAI_BOT_TOUR } from "@t3tools/client-runtime/fwai/guides/fwaiBotTourCopy";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { Msg } from "gt-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { openJobsPanel, useBotJobsView } from "../botJobs/botJobsView";

export type TourStepId = "meet" | "chat" | "workbench" | "all" | "job" | "details";
export type TourSide = "left" | "right" | "top" | "bottom";
export type TourOver = "middle" | "low" | "low-start";

export interface TourStep {
  readonly id: TourStepId;
  readonly title: string | Msg;
  readonly text?: string | Msg;
  /** Lit up; the whole window stays dark without it. */
  readonly spot?: string;
  /** Lit up as wide as this. */
  readonly within?: string;
  /** Lit up a little more one after the other, once. */
  readonly parts?: ReadonlyArray<string>;
  /** What the bubble stands beside, where that is more than what is lit up. */
  readonly beside?: string;
  /** Where the bubble goes, best first. */
  readonly sides: ReadonlyArray<TourSide>;
  /** With no room on any side, it stands on what is lit up: where it hides the least. */
  readonly over?: TourOver;
  /** The user goes on by pressing it, and in no other way. */
  readonly press?: string;
  /** Works meanwhile, for whoever wants to try it. */
  readonly tries?: { readonly area: string; readonly part: string };
  /** Brings what is lit up on screen, where it is not. */
  readonly bring?: (windowRef: ScopedThreadRef) => void;
}

/** The card takes its own place when it fits; the popover is where it is when it does not. */
const bringCard = (ref: ScopedThreadRef) =>
  useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", true);
const CARD = "[data-bot-jobs-card]";
const ALL = `${CARD} [data-bot-jobs-open="today"]`;
const JOB = `[data-bot-jobs-panel] [data-job-row="${EXAMPLE_JOB}"]`;

const { all, chat, details, job, meet, workbench } = FWAI_BOT_TOUR;
const WINDOW: ReadonlyArray<TourStep> = [
  {
    id: "chat",
    ...chat,
    spot: '[data-workspace-area="conversation"], [data-chat-composer-stack="true"]',
    within: '[data-chat-composer-stack="true"]',
    sides: ["right", "left"],
    over: "middle",
  },
  {
    id: "workbench",
    ...workbench,
    spot: CARD,
    parts: ["schedules", "today", "waiting"].map((key) => `${CARD} [data-bot-jobs-group="${key}"]`),
    sides: ["left", "bottom", "top"],
    bring: bringCard,
  },
  {
    id: "all",
    ...all,
    spot: ALL,
    press: ALL,
    beside: CARD,
    sides: ["left", "bottom", "top"],
    bring: bringCard,
  },
  {
    id: "job",
    title: job.title.computer,
    spot: JOB,
    press: JOB,
    sides: ["left", "bottom", "top"],
    bring: (ref) => openJobsPanel(ref, "today"),
  },
  {
    id: "details",
    ...details,
    spot: "[data-bot-job-details]",
    tries: { area: "[data-bot-job-body]", part: "[data-bot-job-answers]" },
    sides: ["right", "left", "bottom", "top"],
    over: "low-start",
    bring: ({ environmentId }) =>
      useBotJobsView.setState({ open: { environmentId, job: EXAMPLE_JOB } }),
  },
];

/** `met`: the user knows fwai Bot, so it starts in its window. */
export const tourSteps = (met: boolean): ReadonlyArray<TourStep> =>
  met ? WINDOW : [{ id: "meet", ...meet, sides: [] }, ...WINDOW];
