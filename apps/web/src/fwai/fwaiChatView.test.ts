import type { RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  fwaiInterruptHandled,
  fwaiInterruptInput,
  fwaiOwnRetryableRunIds,
  fwaiOwnRuns,
  fwaiRightPanelWidthProps,
} from "./fwaiChatView";

const run = (id: string, userMessageId: string, status: string) =>
  ({ id: id as RunId, userMessageId, status }) as never;
const projection = {
  messages: [
    { id: "m-mine", authorAccountId: "me" },
    { id: "m-owner", authorAccountId: "owner" },
  ],
  runs: [run("r-mine", "m-mine", "completed"), run("r-owner", "m-owner", "running")],
} as never;
const collaborator = {
  manageThread: false,
  canOperateThread: false,
  canSendMessages: true,
  signedInUserId: "me",
};
const owner = { ...collaborator, manageThread: true, canOperateThread: true };
const threadId = "t" as ThreadId;

describe("fwaiOwnRuns", () => {
  it("gives the owner every run", () => {
    expect(fwaiOwnRuns(owner, projection)).toEqual({
      ownRunIds: null,
      ownActiveRunId: null,
      canInterrupt: true,
    });
  });

  it("lets a collaborator interrupt only a live run it started", () => {
    const others = fwaiOwnRuns(collaborator, projection);
    expect([...others.ownRunIds!]).toEqual(["r-mine"]);
    expect(others.ownActiveRunId).toBeNull();
    expect(others.canInterrupt).toBe(false);

    const live = {
      messages: (projection as { messages: unknown }).messages,
      runs: [run("r-mine", "m-mine", "running")],
    } as never;
    const own = fwaiOwnRuns(collaborator, live);
    expect(own.ownActiveRunId).toBe("r-mine");
    expect(own.canInterrupt).toBe(true);
    expect(fwaiInterruptInput(threadId, own)).toEqual({
      threadId,
      runId: "r-mine",
      holdQueue: false,
    });
  });

  it("limits workspace retries to a collaborator's own runs", () => {
    const ids = new Set(["r-mine", "r-owner"] as RunId[]);
    expect([...fwaiOwnRetryableRunIds(ids, fwaiOwnRuns(collaborator, projection))]).toEqual([
      "r-mine",
    ]);
    expect(fwaiOwnRetryableRunIds(ids, fwaiOwnRuns(owner, projection))).toBe(ids);
  });
});

describe("fwaiInterruptHandled", () => {
  it("refuses a collaborator without a live run and stops the owner's link task first", async () => {
    const stop = vi.fn(async () => true);
    const env = "e" as never;
    await expect(
      fwaiInterruptHandled(stop, fwaiOwnRuns(collaborator, projection), env, projection),
    ).resolves.toBe(true);
    expect(stop).not.toHaveBeenCalled();
    await expect(
      fwaiInterruptHandled(stop, fwaiOwnRuns(owner, projection), env, projection),
    ).resolves.toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    expect(fwaiInterruptInput(threadId, fwaiOwnRuns(owner, projection))).toEqual({ threadId });
  });
});

describe("fwaiRightPanelWidthProps", () => {
  it("keeps one width for the team panel", () => {
    expect(fwaiRightPanelWidthProps("team", 420, "upstream")).toEqual({
      widthStorageKey: "t3code:team-panel-width",
      defaultWidth: 420,
    });
    expect(fwaiRightPanelWidthProps("preview", 420, "upstream")).toEqual({
      widthStorageKey: "upstream",
    });
  });
});
