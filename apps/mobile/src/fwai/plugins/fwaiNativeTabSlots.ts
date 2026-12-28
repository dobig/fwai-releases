// fwai: which tab each iOS native tab slot renders. Four slots take the first four tabs; the
// Settings slot shows Settings, or a tab that has no slot of its own (opened from the Settings
// overflow list). Plugin tabs make any count possible, so this holds for four, five and more.
import type { NavigationTab } from "../../features/layout/workspace/navigation-tab-order";
import { NATIVE_WORKSPACE_TAB_SLOTS } from "../../features/layout/workspace/workspace-tabs-state";

export function nativeWorkspaceTabSlots(input: {
  readonly order: ReadonlyArray<NavigationTab>;
  readonly selectedTab: NavigationTab;
  readonly settingsOpen: boolean;
}) {
  const primaryTabs = input.order.slice(0, 4);
  const overflow = input.order[4];
  const selectedSlot = input.settingsOpen ? -1 : primaryTabs.indexOf(input.selectedTab);
  const selectedScreenKey =
    selectedSlot === -1 ? "settings" : NATIVE_WORKSPACE_TAB_SLOTS[selectedSlot]!;
  // A selected tab past the fifth has no slot of its own; the Settings slot must show it, not
  // the fifth.
  const settingsTab =
    !input.settingsOpen && selectedSlot === -1
      ? input.selectedTab
      : (overflow ?? input.selectedTab);
  const slotTabs = NATIVE_WORKSPACE_TAB_SLOTS.map((slot, index) =>
    slot === "settings" ? settingsTab : primaryTabs[index],
  );
  return { primaryTabs, selectedSlot, selectedScreenKey, slotTabs };
}
