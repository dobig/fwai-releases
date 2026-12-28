import type { ContextMenuItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";
import { groupBotMenuFlags } from "./chat/fwaiGroupBotThreads";
import { buildFwaiSidebarThreadMenuItems } from "./fwaiSidebarThreadMenu";

const state = {
  canOperate: true,
  canTriage: true,
  grouped: false,
  branch: "main",
  isPinned: false,
  isSettled: false,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  canShareWithGuest: true,
  canShareWithOrganization: true,
  canLinkThreads: true,
  canCopyToEnvironment: true,
  canMoveWorkspace: true,
  canContinueElsewhere: true,
  canTurnIntoProject: true,
  canPopout: true,
  isPoppedOut: false,
  supports: { settlement: true, snooze: true, pinning: true, titleRegeneration: true },
  snoozePresets: [],
  confirmsDelete: true,
  autoSettleEnabled: true,
  autoSettleOptOut: true,
  groups: [],
  canFind: true,
  sharedEnvironment: false,
};

function flatten(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return items.flatMap((item) => [item, ...flatten(item.children ?? [])]);
}

describe("buildFwaiSidebarThreadMenuItems", () => {
  it("is the header's full menu, with fwai's items", () => {
    const ids = flatten(buildFwaiSidebarThreadMenuItems(state)).map((item) => item.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "share-organization",
        "link-threads",
        "copy-to-environment",
        "share-guest",
        "continue-elsewhere",
        "turn-into-project",
        "popout",
        "new-thread-on-branch",
        "auto-settle:disabled",
        "project-settings",
      ]),
    );
    // Find acts on the open thread, whose row alone carries shortcut labels.
    expect(ids).not.toContain("find");
    const open = buildFwaiSidebarThreadMenuItems({ ...state, shortcutLabel: () => null });
    expect(open.map((item) => item.id)).toContain("find");
  });

  it("leaves the developer entries out in general mode, and nothing else", () => {
    const ids = (professionalMode: boolean) =>
      buildFwaiSidebarThreadMenuItems({ ...state, professionalMode }).map((item) => item.id);
    expect(ids(true)).toEqual(buildFwaiSidebarThreadMenuItems(state).map((item) => item.id));
    const general = new Set(ids(false));
    expect(ids(true).filter((id) => !general.has(id))).toEqual([
      "new-thread-on-branch",
      "link-threads",
      "auto-settle",
      "copy",
      "project-settings",
    ]);
  });

  it("lets a colleague in a shared environment manage nothing", () => {
    const items = flatten(buildFwaiSidebarThreadMenuItems({ ...state, sharedEnvironment: true }));
    expect(items.map((item) => item.id)).not.toContain("share-guest");
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "settle")?.disabled).toBe(true);
  });

  it("keeps a group AI's thread free of auto-settle", () => {
    const ids = buildFwaiSidebarThreadMenuItems({ ...state, ...groupBotMenuFlags(true, true) }).map(
      (item) => item.id,
    );
    expect(ids).not.toContain("auto-settle");
  });
});
