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
  /** Shown under the words; it comes and goes, which moves the dialog. */
  readonly error: string | null;
  /** While preparing, out of sight: it can be shown now. */
  readonly onReady: () => void;
  readonly onGone: () => void;
}

/** `Done`: the guide closes. `Left`: another page opened instead. `Failed`: it stays, to try again. */
export type FeatureGuideAttempt =
  | { readonly _tag: "Done" }
  | { readonly _tag: "Left" }
  | { readonly _tag: "Failed"; readonly error: string };

export type FeatureGuideContent = {
  readonly Stage: ComponentType<FeatureGuideStageProps>;
  /** A line under the words, for what the user should know before the last button. */
  readonly note?: string | null;
} & (
  | { readonly start: (router: AnyRouter) => void }
  | {
      /**
       * A last button that takes time and may fail. The user can close the guide meanwhile; then
       * `isOpen` is false and it says itself what went wrong.
       */
      readonly attempt: (router: AnyRouter, isOpen: () => boolean) => Promise<FeatureGuideAttempt>;
    }
);

const LOADERS: Readonly<Record<FeatureGuideId, () => Promise<FeatureGuideContent>>> = {
  "fwai-bot": async () => (await import("./fwaiBotGuideContent")).fwaiBotGuideContent,
  "fwai-bot-invite": async () =>
    (await import("./fwaiBotInviteContent")).loadFwaiBotInviteContent(),
};

const loaded = new Map<FeatureGuideId, FeatureGuideContent>();

export async function loadFeatureGuideContent(
  id: FeatureGuideId,
  loaders: Readonly<Partial<typeof LOADERS>> = LOADERS,
): Promise<void> {
  loaded.set(id, await (loaders[id] ?? LOADERS[id])());
}

/** Loaded before its guide is offered. */
export function featureGuideContent(id: FeatureGuideId): FeatureGuideContent {
  const content = loaded.get(id);
  if (content === undefined) throw new Error(`The guide ${id} has no content loaded.`);
  return content;
}
