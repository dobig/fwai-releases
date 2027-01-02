import { CHAT_BOT_MESSAGES_FEATURE } from "@t3tools/contracts/fwai/relayApi";
import { describe, expect, it } from "vite-plus/test";

import type { FwaiStage } from "./fwaiDesktopIdentity.ts";
import {
  FWAI_FEATURE_STAGES,
  fwaiFeatureEnvironment,
  fwaiFeatureOpen,
  fwaiStageReaches,
} from "./fwaiFeatureStages.ts";

describe("fwaiStageReaches", () => {
  it.each<[FwaiStage, FwaiStage, boolean]>([
    ["dev", "dev", true],
    ["dev", "staging", false],
    ["dev", "prod", false],
    ["staging", "dev", true],
    ["staging", "staging", true],
    ["staging", "prod", false],
    ["prod", "dev", true],
    ["prod", "staging", true],
    ["prod", "prod", true],
  ])("a feature open as far as %s, in %s → %s", (featureStage, environment, open) => {
    expect(fwaiStageReaches(featureStage, environment)).toBe(open);
  });
});

describe("fwaiFeatureEnvironment", () => {
  it.each([
    ["dev", "dev"],
    [" staging ", "staging"],
    ["prod", "prod"],
    ["", "prod"],
    [undefined, "prod"],
    [null, "prod"],
    ["Staging", "prod"],
    ["preview", "prod"],
    [1, "prod"],
  ])("%j → %s", (value, environment) => {
    expect(fwaiFeatureEnvironment(value)).toBe(environment);
  });

  it("opens only prod features when the environment is missing", () => {
    expect(fwaiStageReaches("prod", fwaiFeatureEnvironment(undefined))).toBe(true);
    expect(fwaiStageReaches("staging", fwaiFeatureEnvironment(undefined))).toBe(false);
    expect(fwaiStageReaches("dev", fwaiFeatureEnvironment(undefined))).toBe(false);
  });
});

describe("FWAI_FEATURE_STAGES", () => {
  it("keeps Focus on dev and staging, off prod", () => {
    expect(FWAI_FEATURE_STAGES.focus).toBe("staging");
    expect(fwaiFeatureOpen("focus", "dev")).toBe(true);
    expect(fwaiFeatureOpen("focus", "staging")).toBe(true);
    expect(fwaiFeatureOpen("focus", "prod")).toBe(false);
  });

  it.each([
    "agentMessages",
    "clientSync",
    CHAT_BOT_MESSAGES_FEATURE,
    "shareMessages",
    "linkMessages",
    "vaultMessages",
    "botJobs",
  ] as const)("opens %s everywhere", (feature) => {
    expect(FWAI_FEATURE_STAGES[feature]).toBe("prod");
    for (const environment of ["dev", "staging", "prod"] as const) {
      expect(fwaiFeatureOpen(feature, environment)).toBe(true);
    }
  });

  it("keeps a feature closed where a table passed in says so", () => {
    const stages = { ...FWAI_FEATURE_STAGES, clientSync: "dev" } as const;
    expect(fwaiFeatureOpen("clientSync", "dev", stages)).toBe(true);
    expect(fwaiFeatureOpen("clientSync", "staging", stages)).toBe(false);
    expect(fwaiFeatureOpen("clientSync", "prod", stages)).toBe(false);
    expect(fwaiFeatureOpen("clientSync", "prod", {})).toBe(false);
  });
});
