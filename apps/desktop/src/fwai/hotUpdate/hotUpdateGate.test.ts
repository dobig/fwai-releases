import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import { describe, expect, it } from "vite-plus/test";

import { hotUpdateChannelForStage } from "./hotUpdateGate.ts";

describe("hotUpdateChannelForStage", () => {
  it("maps each stage to its own channel, one to one", () => {
    const stages = ["prod", "staging", "dev"] as const;
    expect(stages.map(hotUpdateChannelForStage)).toEqual(["production", "preview", "dev"]);
  });

  it("throws for a stage it does not know instead of following production", () => {
    expect(() => hotUpdateChannelForStage("qa" as FwaiStage)).toThrow(/No hot update channel/u);
  });
});
