import { fwaiFeatureOpen } from "@t3tools/shared/fwaiFeatureStages";
import { describe, expect, it } from "vite-plus/test";

import { mobileFeatureEnvironment } from "./fwaiFeatureEnvironment";
import { focusAvailableForVariant } from "./focus/focusVariant";

describe("mobileFeatureEnvironment", () => {
  it.each([
    ["development", "dev", true],
    ["dev", "dev", true],
    ["preview", "staging", true],
    ["production", "prod", false],
    [undefined, "prod", false],
    ["staging", "prod", false],
    ["toString", "prod", false],
  ] as const)("%s → %s, Focus %s", (variant, environment, focus) => {
    expect(mobileFeatureEnvironment(variant)).toBe(environment);
    expect(fwaiFeatureOpen("focus", environment)).toBe(focus);
    expect(focusAvailableForVariant(variant)).toBe(focus);
  });
});
