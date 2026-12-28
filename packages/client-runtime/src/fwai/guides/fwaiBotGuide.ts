// fwai: the guide that introduces fwai Bot: what it says, in the words its real menu uses.
import { msg } from "gt-i18n";

import type { FeatureGuide } from "./featureGuides.ts";

/** The figure's own menu, on the screen and in the guide. */
export const AGENT_FIGURE_MENU = {
  still: msg("Switch to still"),
  animated: msg("Switch to animated"),
  shrink: msg("Shrink to the header"),
  settings: msg({ context: "menu of fwai Bot's figure" })`Settings`,
  off: msg({ context: "menu of fwai Bot's figure" })`Turn off`,
} as const;

export const FWAI_BOT_GUIDE_SCENE = {
  ask: msg("Turn this week's meeting notes into one page"),
  reply: msg("Done. The key points come first."),
  menu: [
    AGENT_FIGURE_MENU.still,
    AGENT_FIGURE_MENU.shrink,
    AGENT_FIGURE_MENU.settings,
    AGENT_FIGURE_MENU.off,
  ],
} as const;

/** Also true after a turn-on by hand; most people never turned it on themselves. */
const HELLO = msg(
  "I'm already on. Just tell me what you need done. If you don't need me, turn me off in Settings → fwai Bot.",
);

export const FWAI_BOT_GUIDE = {
  id: "fwai-bot",
  audience: "either",
  mayShow: ({ agentOn }) => agentOn,
  pages: [
    { title: msg("Hello, I'm fwai Bot"), text: { computer: HELLO, phone: HELLO } },
    {
      title: msg("I'll step aside whenever you like"),
      text: {
        computer: msg(
          "In our chat I wait at the top right; click me and I come out. Right-click me to shrink me, make me still or turn me off, or drag me anywhere.",
        ),
        phone: msg(
          "Touch and hold me to shrink me, make me still or turn me off. You can also drag me anywhere.",
        ),
      },
    },
  ],
  start: msg("Start chatting"),
} as const satisfies FeatureGuide;
