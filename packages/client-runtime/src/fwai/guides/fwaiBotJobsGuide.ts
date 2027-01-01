// fwai: the tour of fwai Bot's window, where its jobs are: the user is taken through the real thing
// and presses along. Whoever has not met fwai Bot gets a step about it first. What it says is in
// `fwaiBotTourCopy.ts`; where it goes is each client's own.
import type { FeatureGuide } from "./featureGuides.ts";
import { FWAI_BOT_JOBS_MARK, FWAI_BOT_MARK, fwaiBotGuideFor } from "./fwaiBotGuideChoice.ts";
import { FWAI_BOT_INVITE } from "./fwaiBotInvite.ts";

export const FWAI_BOT_JOBS_GUIDE = {
  id: FWAI_BOT_JOBS_MARK,
  audience: "each",
  mayShow: (context, marks) =>
    context.atAgentWindow === true && fwaiBotGuideFor(context, marks) === "jobs",
} as const satisfies FeatureGuide;

export const FWAI_BOT_WITH_JOBS_GUIDE = {
  id: "fwai-bot-with-jobs",
  marks: [FWAI_BOT_MARK, FWAI_BOT_JOBS_MARK],
  introducedBy: FWAI_BOT_INVITE.id,
  audience: "each",
  mayShow: (context, marks) =>
    context.atAgentWindow === true && fwaiBotGuideFor(context, marks) === "both",
} as const satisfies FeatureGuide;
