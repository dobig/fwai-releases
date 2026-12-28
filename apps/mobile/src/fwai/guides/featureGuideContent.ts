// fwai: what each guide shows above its words on the phone, and where its last button leads.
import type { FeatureGuideId } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import type { ComponentType } from "react";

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

export interface FeatureGuideContent {
  readonly Stage: ComponentType<FeatureGuideStageProps>;
}

const LOADERS: Readonly<Record<FeatureGuideId, () => Promise<FeatureGuideContent>>> = {
  "fwai-bot": async () => (await import("./fwaiBotGuideContent")).fwaiBotGuideContent,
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
