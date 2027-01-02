// fwai: guides that introduce a new feature once. Add one here, and its content in each client that
// shows it; docs/fwai/feature-guides.md says how.
import type { FeatureGuideEnd } from "@t3tools/contracts/fwai/relayApi";
import type { Msg } from "gt-i18n";

import { FWAI_BOT_GUIDE } from "./fwaiBotGuide.ts";
import type { AgentJobs } from "./fwaiBotGuideChoice.ts";
import { FWAI_BOT_INVITE } from "./fwaiBotInvite.ts";
import { FWAI_BOT_JOBS_GUIDE, FWAI_BOT_WITH_JOBS_GUIDE } from "./fwaiBotJobsGuide.ts";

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
  /** Its computer keeps its work as jobs, and this client shows them. */
  readonly agentJobs: AgentJobs;
  /** Its window is on screen, and nothing in it waits for the user. */
  readonly atAgentWindow?: boolean;
}

/** What is known of other guides, here and on the account's other devices. */
export interface FeatureGuideHistory {
  /** On this kind of device. */
  readonly seen: (id: string) => boolean;
  /** On a computer or a phone. */
  readonly seenAnywhere: (id: string) => boolean;
  /** It was on this screen since the app was opened. */
  readonly shownThisRun: (id: string) => boolean;
}

export interface FeatureGuidePage {
  readonly title: string | Msg;
  /** By the kind of device, where what to press differs. */
  readonly text: Readonly<Record<FeatureGuideEnd, string | Msg>>;
}

/** A guide with no pages is a tour through the app itself, which its client draws. */
export interface FeatureGuide {
  /** Lowercase words joined by `-`. Remembered for good: a new id shows the guide again. */
  readonly id: string;
  readonly audience: FeatureGuideAudience;
  /** What it leaves in memory, when not its own id: seeing it is seeing all of these. */
  readonly marks?: readonly [string, ...ReadonlyArray<string>];
  /**
   * The guide that says the same as this one's beginning. Whoever just turned the feature on from
   * it starts after that.
   */
  readonly introducedBy?: string;
  /** Asked again once the relay said what other devices showed. */
  readonly mayShow: (context: FeatureGuideContext, history: FeatureGuideHistory) => boolean;
}

/** One that shows as a dialog, page by page. */
export interface PagedFeatureGuide extends FeatureGuide {
  readonly pages: readonly [FeatureGuidePage, ...ReadonlyArray<FeatureGuidePage>];
  /** The last page's button; pressing it also does what the client gives the guide to do. */
  readonly start: string | Msg;
  /** The first page's other button, when it is not "Skip". */
  readonly skip?: string | Msg;
}

/** Its pages, without the first for whoever was introduced to it already. */
export function pagesToShow(
  { pages }: Pick<PagedFeatureGuide, "pages">,
  introduced: boolean,
): PagedFeatureGuide["pages"] {
  const [, second, ...others] = pages;
  return introduced && second !== undefined ? [second, ...others] : pages;
}

export const FEATURE_GUIDES = [
  FWAI_BOT_GUIDE,
  // Before the one for the jobs alone: looking at it asks the relay whether fwai Bot was met.
  FWAI_BOT_WITH_JOBS_GUIDE,
  FWAI_BOT_JOBS_GUIDE,
  FWAI_BOT_INVITE,
] as const satisfies ReadonlyArray<FeatureGuide>;
export type FeatureGuideId = (typeof FEATURE_GUIDES)[number]["id"];
