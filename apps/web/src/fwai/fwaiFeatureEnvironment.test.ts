import { fwaiFeatureOpen } from "@t3tools/shared/fwaiFeatureStages";
import { describe, expect, it } from "vite-plus/test";

import { webFeatureEnvironment } from "./fwaiFeatureEnvironment";

describe("webFeatureEnvironment", () => {
  it.each([
    { name: "local dev", dev: true, stage: "", environment: "dev", focus: true },
    { name: "local dev naming prod", dev: true, stage: "prod", environment: "dev", focus: true },
    { name: "dev build", dev: false, stage: "dev", environment: "dev", focus: true },
    { name: "staging build", dev: false, stage: "staging", environment: "staging", focus: true },
    { name: "prod build", dev: false, stage: "prod", environment: "prod", focus: false },
    { name: "empty stage", dev: false, stage: "", environment: "prod", focus: false },
    { name: "missing stage", dev: false, stage: undefined, environment: "prod", focus: false },
    { name: "unknown stage", dev: false, stage: "nightly", environment: "prod", focus: false },
  ] as const)("$name → $environment, Focus $focus", ({ dev, stage, environment, focus }) => {
    expect(webFeatureEnvironment({ dev, stage })).toBe(environment);
    expect(fwaiFeatureOpen("focus", webFeatureEnvironment({ dev, stage }))).toBe(focus);
  });
});
