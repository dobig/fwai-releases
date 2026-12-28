import { describe, expect, it } from "vite-plus/test";

import type { NavigationTab } from "../../features/layout/workspace/navigation-tab-order";
import { nativeWorkspaceTabSlots } from "./fwaiNativeTabSlots";

const plugin = (id: string) => `plugin:env-1:${id}` as const;

describe("iOS native tab slots", () => {
  const four: NavigationTab[] = ["threads", "messages", "inbox", plugin("todo")];
  const five: NavigationTab[] = [...four, plugin("board")];
  const six: NavigationTab[] = [...five, plugin("notes")];

  it.each([
    ["four", four],
    ["five", five],
    ["six", six],
  ])("highlights a tab with its own slot among %s tabs", (_name, order) => {
    const slots = nativeWorkspaceTabSlots({ order, selectedTab: "inbox", settingsOpen: false });
    expect(slots.selectedScreenKey).toBe("third");
    expect(slots.slotTabs.slice(0, 4)).toEqual(order.slice(0, 4));
  });

  it("shows Settings in its slot over four tabs", () => {
    const slots = nativeWorkspaceTabSlots({
      order: four,
      selectedTab: "threads",
      settingsOpen: true,
    });
    expect(slots.selectedScreenKey).toBe("settings");
    expect(slots.slotTabs[4]).toBe("threads");
  });

  it("shows the fifth tab in the Settings slot when it is selected", () => {
    const slots = nativeWorkspaceTabSlots({
      order: five,
      selectedTab: plugin("board"),
      settingsOpen: false,
    });
    expect(slots.selectedScreenKey).toBe("settings");
    expect(slots.slotTabs[4]).toBe(plugin("board"));
  });

  it("shows a selected sixth tab in the Settings slot, not the fifth", () => {
    const slots = nativeWorkspaceTabSlots({
      order: six,
      selectedTab: plugin("notes"),
      settingsOpen: false,
    });
    expect(slots.selectedScreenKey).toBe("settings");
    expect(slots.slotTabs[4]).toBe(plugin("notes"));
    const settings = nativeWorkspaceTabSlots({
      order: six,
      selectedTab: "threads",
      settingsOpen: true,
    });
    expect(settings.slotTabs[4]).toBe(plugin("board"));
  });
});
