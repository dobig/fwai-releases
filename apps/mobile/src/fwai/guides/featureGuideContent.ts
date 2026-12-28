// fwai: what each guide shows above its words on the phone, and where its last button leads.
import type { FeatureGuideId } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import type { ComponentType } from "react";

import type { RootStackNavigation } from "../../lib/root-stack-reset";

export interface FeatureGuideStageProps {
  readonly page: number;
  /** `leaving` plays the way out; the guide goes once the stage calls `onGone`. */
  readonly phase: "preparing" | "open" | "leaving";
  /** The last page's button closed it: the stage opens the feature on its way out. */
  readonly started: boolean;
  /** The card's picture area, in window points, once it is laid out. */
  readonly stage: StageBox | null;
  /** While preparing, out of sight: it can be shown now. */
  readonly onReady: () => void;
  readonly onGone: () => void;
}
export interface StageBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** `Done`: the guide closes. `Left`: another page opened instead. `Failed`: it stays, to try again. */
export type FeatureGuideAttempt =
  | { readonly _tag: "Done" }
  | { readonly _tag: "Left" }
  | { readonly _tag: "Failed"; readonly error: string };

export interface FeatureGuideContent {
  readonly Stage: ComponentType<FeatureGuideStageProps>;
  /** A line under the words, for what the user should know before the last button. */
  readonly note?: string | null;
  /**
   * A last button that takes time and may fail, in place of the stage opening the feature. The user
   * can close the guide meanwhile; then `isOpen` is false and it says itself what went wrong.
   */
  readonly attempt?: (
    navigation: RootStackNavigation,
    isOpen: () => boolean,
  ) => Promise<FeatureGuideAttempt>;
}

const LOADERS: Readonly<Record<FeatureGuideId, () => Promise<FeatureGuideContent>>> = {
  "fwai-bot": async () => (await import("./fwaiBotGuideContent")).fwaiBotGuideContent,
  "fwai-bot-invite": async () =>
    (await import("./fwaiBotInviteContent")).loadFwaiBotInviteContent(),
};

const loaded = new Map<FeatureGuideId, FeatureGuideContent>();

export async function loadFeatureGuideContent(id: FeatureGuideId): Promise<void> {
  loaded.set(id, await LOADERS[id]());
}

/** Loaded before its guide is offered. */
export function featureGuideContent(id: FeatureGuideId): FeatureGuideContent {
  const content = loaded.get(id);
  if (content === undefined) throw new Error(`The guide ${id} has no content loaded.`);
  return content;
}
