// fwai: the environment this bundle belongs to, for the phased feature table.
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import {
  type FwaiFeature,
  fwaiFeatureEnvironment,
  fwaiFeatureOpen,
} from "@t3tools/shared/fwaiFeatureStages";

/** The Vite dev server is local dev; a build is the stage it was built for, prod when unnamed. */
export function webFeatureEnvironment(build: {
  readonly dev: boolean;
  readonly stage: string | undefined;
}): FwaiStage {
  return build.dev ? "dev" : fwaiFeatureEnvironment(build.stage);
}

export const FWAI_WEB_ENVIRONMENT = webFeatureEnvironment({
  dev: import.meta.env.DEV,
  stage: import.meta.env.VITE_T3CODE_FWAI_STAGE,
});

/** A feature the server serves is also refused there (apps/server/src/fwai/fwaiFeatureGate.ts). */
export const fwaiWebFeatureOpen = (feature: FwaiFeature) =>
  fwaiFeatureOpen(feature, FWAI_WEB_ENVIRONMENT);
