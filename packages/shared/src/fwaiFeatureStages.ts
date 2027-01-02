// fwai: the one table of phased features. Clients, the server, the relay and
// the promote list (scripts/fwai-feature-stages.ts, which loads this file from two commits) all
// read it, so it stays plain data with no runtime imports.
import type { FwaiStage } from "./fwaiDesktopIdentity.ts";

/**
 * Each big feature built in phases, and the farthest environment it is open in: `dev` opens it on
 * dev only, `staging` on dev and staging, `prod` everywhere. Remove a feature once it is on prod
 * and stable.
 */
export const FWAI_FEATURE_STAGES = {
  /** The Focus view; users still turn it on in Labs. */
  focus: "staging",
  /** The personal agent on the message channel, with the handling computer as its record. */
  agentMessages: "prod",
  /** Phones, the web and desktop windows on the message channel. */
  clientSync: "prod",
  /** Group AIs and group tasks on the message channel. */
  chatBotMessages: "prod",
  /** Thread shares' grants and status on the message channel. */
  shareMessages: "prod",
  /** Linked threads' tasks, views and activity on the message channel. */
  linkMessages: "prod",
  /** The relay's vault-changed hint on the message channel. */
  vaultMessages: "prod",
  /** fwai Bot keeps work as jobs, each with an owner, in its Workbench. */
  botJobs: "prod",
} as const satisfies Readonly<Record<string, FwaiStage>>;

export type FwaiFeature = keyof typeof FWAI_FEATURE_STAGES;

const REACH: Readonly<Record<FwaiStage, number>> = { dev: 0, staging: 1, prod: 2 };

/** The environment a build or deploy names; nothing, or a name it cannot read, counts as prod. */
export function fwaiFeatureEnvironment(value: unknown): FwaiStage {
  const name = typeof value === "string" ? value.trim() : "";
  return name === "dev" || name === "staging" ? name : "prod";
}

/** Whether a feature that goes as far as `featureStage` is open in `environment`. */
export function fwaiStageReaches(featureStage: FwaiStage, environment: FwaiStage): boolean {
  return REACH[environment] <= REACH[featureStage];
}

/** Whether `feature` is open in `environment`; tests pass their own table to keep one closed. */
export function fwaiFeatureOpen(
  feature: FwaiFeature,
  environment: FwaiStage,
  stages: Readonly<Record<string, FwaiStage>> = FWAI_FEATURE_STAGES,
): boolean {
  const stage = stages[feature];
  return stage !== undefined && fwaiStageReaches(stage, environment);
}
