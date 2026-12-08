import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { setGroupBotThreadReader } from "./chat/fwaiGroupBotThreads";
import { fwaiActionMenu } from "./fwaiSidebar";
import { fwaiSidebarThreads } from "./fwaiSidebarSections";

describe("fwaiSidebarThreads", () => {
  const threads = [
    { id: "t1", environmentId: "env" },
    { id: "agent", environmentId: "env" },
    { id: "agent", environmentId: "other" },
    { id: "personal-agent-req-1", environmentId: "env" },
  ];

  it("hides the personal agent's thread and its per-request threads", () => {
    expect(fwaiSidebarThreads(threads, { threadId: "agent", environmentId: "env" })).toEqual([
      { id: "t1", environmentId: "env" },
      { id: "agent", environmentId: "other" },
    ]);
    expect(fwaiSidebarThreads(threads, null)).toHaveLength(3);
  });
});

describe("fwaiActionMenu", () => {
  const thread = {
    environmentId: "env" as EnvironmentId,
    lineage: { relationshipToParent: null },
  };

  it("takes managing away from a colleague in a shared environment", () => {
    expect(fwaiActionMenu(thread, true, true)).toMatchObject({
      canOperate: false,
      canTriage: false,
      canShareWithGuest: false,
      canLinkThreads: true,
    });
    expect(fwaiActionMenu(thread, false, true)).not.toHaveProperty("canOperate");
  });

  it("never links subagent threads or without the caller's permission", () => {
    const subagent = { ...thread, lineage: { relationshipToParent: "subagent" } };
    expect(fwaiActionMenu(subagent, false, true).canLinkThreads).toBe(false);
    expect(fwaiActionMenu(thread, false, undefined).canLinkThreads).toBe(false);
  });

  it("offers no pin, settle or snooze on a group AI's thread", () => {
    const botThread = { ...thread, id: "thread-bot" as ThreadId };
    setGroupBotThreadReader((ref) => ref.threadId === "thread-bot");
    expect(fwaiActionMenu(botThread, false, true, { titleRegeneration: true })).toMatchObject({
      isPinned: false,
      supports: {
        settlement: false,
        autoSettleOptOut: false,
        snooze: false,
        pinning: false,
        titleRegeneration: true,
      },
    });
    const other = { ...thread, id: "thread-other" as ThreadId };
    expect(fwaiActionMenu(other, false, true, { titleRegeneration: true })).not.toHaveProperty(
      "supports",
    );
    setGroupBotThreadReader(() => false);
  });
});
