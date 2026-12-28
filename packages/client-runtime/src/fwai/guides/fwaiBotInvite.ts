// fwai: the guide for people whose fwai Bot is off: what it does for them, and a button that turns
// it on. Once it is on, fwai Bot's own guide (fwaiBotGuide.ts) follows.
import { msg } from "gt-i18n";
import * as Option from "effect/Option";

import type { RelayPersonalAgentState } from "../../relay/personalAgent.ts";
import type { FeatureGuide } from "./featureGuides.ts";

export const FWAI_BOT_INVITE_SCENE = {
  ask: msg("Sort last week's feedback and tell me when it's done"),
  reply: msg("Done. One thing needs your decision."),
} as const;

const WHAT_IT_DOES = msg(
  "I'm fwai Bot. Tell me what you need: I get it done in the background, keep an eye on it and report back to you.",
);

export const FWAI_BOT_INVITE = {
  id: "fwai-bot-invite",
  audience: "either",
  mayShow: ({ agentInvitable }) => agentInvitable,
  pages: [
    {
      title: msg("Want an assistant for your work?"),
      text: { computer: WHAT_IT_DOES, phone: WHAT_IT_DOES },
    },
  ],
  start: msg({ context: "button, turns fwai Bot on" })`Turn on`,
  skip: msg({ context: "button, declines turning fwai Bot on for now" })`Maybe later`,
} as const satisfies FeatureGuide;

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
