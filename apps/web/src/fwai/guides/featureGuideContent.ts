// fwai: what each guide shows above its words on web and desktop, and what its last button does.
import type { FeatureGuideId } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import type { AnyRouter } from "@tanstack/react-router";
import type { ComponentType } from "react";

/** `leaving` plays the way out; the guide goes once the stage calls `onGone`. */
export type FeatureGuideStagePhase = "preparing" | "open" | "leaving";

export interface FeatureGuideStageProps {
  readonly page: number;
  readonly phase: FeatureGuideStagePhase;
  /** The user goes on to the feature, rather than back to what they were doing. */
  readonly started: boolean;
  /** The dialog's picture area, once the dialog is open. */
  readonly stage: HTMLElement | null;
  /** While preparing, out of sight: it can be shown now. */
  readonly onReady: () => void;
  readonly onGone: () => void;
}

export interface FeatureGuideContent {
  readonly Stage: ComponentType<FeatureGuideStageProps>;
  readonly start: (router: AnyRouter) => void;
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
