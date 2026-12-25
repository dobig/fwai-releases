import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../state/own-shared-runs", () => ({ useOwnSharedRuns: vi.fn() }));

import type { RunId } from "@t3tools/contracts";
import { fwaiThreadQueueAccess } from "./fwaiThreadQueue";

const id = (value: string) => value as RunId;
const workflow = (activeRunId: string | null) => ({
  canPromoteToSteer: true,
  canSendNow: false,
  activeRun: activeRunId === null ? null : { id: id(activeRunId) },
});

describe("fwaiThreadQueueAccess", () => {
  it("leaves the owner's queue as upstream sees it", () => {
    const owner = fwaiThreadQueueAccess(workflow("live"), null);
    expect(owner.workflow?.canPromoteToSteer).toBe(true);
    expect(owner.isOwn(id("anything"))).toBe(true);
    expect(owner.ownsQueue).toBe(true);
  });

  it("lets a collaborator steer only into its own live turn", () => {
    const own = new Set([id("mine")]);
    expect(fwaiThreadQueueAccess(workflow("mine"), own).workflow?.canPromoteToSteer).toBe(true);
    const others = fwaiThreadQueueAccess(workflow("owner-run"), own);
    expect(others.workflow?.canPromoteToSteer).toBe(false);
    expect(others.workflow?.canSendNow).toBe(false);
    expect(fwaiThreadQueueAccess(workflow(null), own).workflow?.canPromoteToSteer).toBe(false);
  });

  it("limits a collaborator to its own queued messages and keeps the held queue the owner's", () => {
    const access = fwaiThreadQueueAccess(workflow("mine"), new Set([id("mine")]));
    expect(access.isOwn(id("mine"))).toBe(true);
    expect(access.isOwn(id("theirs"))).toBe(false);
    expect(access.ownsQueue).toBe(false);
    expect(fwaiThreadQueueAccess(null, new Set()).workflow).toBeNull();
  });
});
