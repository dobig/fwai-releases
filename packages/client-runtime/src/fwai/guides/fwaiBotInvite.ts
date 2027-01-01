// fwai: the guide for people whose fwai Bot is off: what it does for them, and a button that turns
// it on. Once it is on, fwai Bot's own guide (fwaiBotGuide.ts) follows.
import { msg } from "gt-i18n";
import * as Option from "effect/Option";

import type { RelayPersonalAgentState } from "../../relay/personalAgent.ts";
import type { PagedFeatureGuide } from "./featureGuides.ts";
import { FWAI_BOT_TOUR } from "./fwaiBotTourCopy.ts";

export const FWAI_BOT_INVITE_SCENE = {
  ask: msg("Sort last week's feedback"),
  reply: msg("Done. One thing needs your decision."),
} as const;

export const FWAI_BOT_INVITE = {
  id: "fwai-bot-invite",
  audience: "either",
  mayShow: ({ agentInvitable }) => agentInvitable,
  pages: [
    {
      title: FWAI_BOT_TOUR.meet.title,
      text: { computer: FWAI_BOT_TOUR.meet.text, phone: FWAI_BOT_TOUR.meet.text },
    },
  ],
  start: msg({ context: "button, turns fwai Bot on" })`Turn on`,
  skip: msg({ context: "button, declines turning fwai Bot on for now" })`Maybe later`,
} as const satisfies PagedFeatureGuide;

interface FwaiBotAccount {
  readonly state: Pick<RelayPersonalAgentState, "agent" | "loaded" | "error" | "turnedOff">;
  /**
   * A computer still has a conversation with it, so it was on before. The relay only remembers an
   * off since it began to record them.
   */
  readonly hadConversation: boolean;
}

/**
 * `neverOn`: the account's fwai Bot is known to be off, and nobody turned it off. `settled`: it is
 * on, was before, or the relay is too old to say. `unknown`: no answer, or not a current one.
 */
export function fwaiBotStanding({
  state,
  hadConversation,
}: FwaiBotAccount): "unknown" | "neverOn" | "settled" {
  if (state.agent !== null || hadConversation) return "settled";
  if (!state.loaded || Option.isSome(state.error)) return "unknown";
  return state.turnedOff === false ? "neverOn" : "settled";
}

/** Whether the account may be invited. Anything not known counts against it. */
export const isFwaiBotInvitable = (
  input: FwaiBotAccount & {
    /** It may still turn on by itself, here or on another of the account's computers. */
    readonly turningOnByItself: boolean;
  },
): boolean => fwaiBotStanding(input) === "neverOn" && !input.turningOnByItself;
