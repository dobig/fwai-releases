// fwai: guides that introduce a new feature once. Add one here, and its content in each client that
// shows it; docs/fwai/feature-guides.md says how.
import type { FeatureGuideEnd } from "@t3tools/contracts/fwai/relayApi";
import type { Msg } from "gt-i18n";

import { FWAI_BOT_GUIDE } from "./fwaiBotGuide.ts";
import { FWAI_BOT_INVITE } from "./fwaiBotInvite.ts";

/**
 * Who must see a guide. `either`: once on a computer or a phone is enough for both. `each`: a
 * computer and a phone show it once each. `computer`, `phone`: only that one shows it.
 */
export type FeatureGuideAudience = "either" | "each" | FeatureGuideEnd;

/** What a guide may ask before it shows. */
export interface FeatureGuideContext {
  /** The account's fwai Bot is on. */
  readonly agentOn: boolean;
  /** It is off, and the account may be invited to turn it on (`isFwaiBotInvitable`). */
  readonly agentInvitable: boolean;
}

export interface FeatureGuidePage {
  readonly title: string | Msg;
  /** By the kind of device, where what to press differs. */
  readonly text: Readonly<Record<FeatureGuideEnd, string | Msg>>;
}

export interface FeatureGuide {
  /** Lowercase words joined by `-`. Remembered for good: a new id shows the guide again. */
  readonly id: string;
  readonly audience: FeatureGuideAudience;
  readonly mayShow: (context: FeatureGuideContext) => boolean;
  readonly pages: readonly [FeatureGuidePage, ...ReadonlyArray<FeatureGuidePage>];
  /** The last page's button; pressing it also does what the client gives the guide to do. */
  readonly start: string | Msg;
  /** The first page's other button, when it is not "Skip". */
  readonly skip?: string | Msg;
}

export const FEATURE_GUIDES = [
  FWAI_BOT_GUIDE,
  FWAI_BOT_INVITE,
] as const satisfies ReadonlyArray<FeatureGuide>;
export type FeatureGuideId = (typeof FEATURE_GUIDES)[number]["id"];
