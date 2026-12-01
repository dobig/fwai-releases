import type { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { fwaiQueuedRunAccess } from "./fwaiQueuedRuns";

const id = (value: string) => value as RunId;

describe("fwaiQueuedRunAccess", () => {
  it("lets the owner manage every run", () => {
    const access = fwaiQueuedRunAccess(null, { id: id("live") });
    expect(access.mine(id("any"))).toBe(true);
    expect(access.activeRunMine).toBe(true);
    expect(access.mineItem(null)).toBe(false);
  });

  it("limits a collaborator to its own runs and to steering into its own turn", () => {
    const access = fwaiQueuedRunAccess(new Set([id("mine")]), { id: id("owner-live") });
    expect(access.mine(id("mine"))).toBe(true);
    expect(access.mine(id("theirs"))).toBe(false);
    expect(access.activeRunMine).toBe(false);
    expect(access.mineItem(id("mine"))).toBe(true);
    expect(fwaiQueuedRunAccess(new Set([id("mine")]), null).activeRunMine).toBe(false);
  });
});
