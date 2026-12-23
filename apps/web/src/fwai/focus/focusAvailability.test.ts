import { describe, expect, it } from "vite-plus/test";

import { isFocusBuild } from "./focusAvailability";

describe("isFocusBuild", () => {
  it.each([
    { name: "local dev", dev: true, stage: "", expected: true },
    { name: "staging", dev: false, stage: "staging", expected: true },
    { name: "prod", dev: false, stage: "prod", expected: false },
    { name: "empty stage", dev: false, stage: "", expected: false },
    { name: "missing stage", dev: false, stage: undefined, expected: false },
    { name: "invalid stage", dev: false, stage: "nightly", expected: false },
  ])("$name → $expected", ({ dev, stage, expected }) => {
    expect(isFocusBuild({ dev, stage })).toBe(expected);
  });
});
