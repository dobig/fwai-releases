// fwai: the guide that introduces fwai Bot: what it says, in the words its real menu uses.
import { msg } from "gt-i18n";

import type { PagedFeatureGuide } from "./featureGuides.ts";
import { FWAI_BOT_MARK, fwaiBotGuideFor } from "./fwaiBotGuideChoice.ts";
import { FWAI_BOT_INVITE } from "./fwaiBotInvite.ts";
import { FWAI_BOT_TOUR } from "./fwaiBotTourCopy.ts";

/** The figure's own menu, on the screen and in the guide. */
export const AGENT_FIGURE_MENU = {
  still: msg("Switch to still"),
  animated: msg("Switch to animated"),
  shrink: msg("Shrink to the header"),
  settings: msg({ context: "menu of fwai Bot's figure" })`Settings`,
  off: msg({ context: "menu of fwai Bot's figure" })`Turn off`,
} as const;

export const FWAI_BOT_GUIDE_SCENE = {
  ask: msg("Sum up this week's meetings"),
  reply: msg("The summary is ready."),
  menu: [
    AGENT_FIGURE_MENU.still,
    AGENT_FIGURE_MENU.shrink,
    AGENT_FIGURE_MENU.settings,
    AGENT_FIGURE_MENU.off,
  ],
} as const;

/** Most people never turned it on themselves, so it says where to turn it off. */
const WHO_IT_IS = msg(
  "Your personal AI assistant for tasks and projects. You can turn it off in Settings.",
);

export const FWAI_BOT_GUIDE = {
  id: FWAI_BOT_MARK,
  audience: "either",
  introducedBy: FWAI_BOT_INVITE.id,
  mayShow: (context, marks) => fwaiBotGuideFor(context, marks) === "own",
  pages: [
    { title: FWAI_BOT_TOUR.meet.title, text: { computer: WHO_IT_IS, phone: WHO_IT_IS } },
    {
      title: msg("Move or hide fwai Bot"),
      text: {
        computer: msg("Right-click to shrink it, keep it still or close it."),
        phone: msg("Touch and hold to shrink it, keep it still or close it."),
      },
    },
  ],
  start: msg("Start chatting"),
} as const satisfies PagedFeatureGuide;
