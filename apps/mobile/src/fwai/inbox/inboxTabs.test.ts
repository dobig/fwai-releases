import { describe, expect, it } from "vite-plus/test";

import {
  effectiveHiddenNavigationTabs,
  NAVIGATION_TAB_ORDER,
  resolveSelectedNavigationTab,
  selectedNavigationTab,
  visibleNavigationTabs,
} from "../../features/layout/workspace/navigation-tab-order";
import type { NavigationTab } from "../../features/layout/workspace/navigation-tab-order";
import type { Preferences } from "../../persistence/mobile-preferences";
import { FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT } from "../../fwaiFeatures";
import {
  FWAI_NAVIGATION_TABS_RESET,
  fwaiHiddenByHand,
  fwaiToggleHiddenTab,
  isFwaiSettingsTab,
  selectableHiddenTabs,
  withFwaiTabsHidden,
} from "./inboxTabs";

// What the tab bar and the selection compute, as navigation-tabs.ts and WorkspaceTabsContext do.
function tabBar(input: {
  readonly saved?: Preferences;
  readonly chatEnabled: boolean;
  readonly selected: NavigationTab;
}) {
  const hidden = effectiveHiddenNavigationTabs(
    withFwaiTabsHidden(fwaiHiddenByHand(input.saved, []), input.chatEnabled, true),
    input.selected,
    input.saved?.sharedSlotTab,
    [],
  );
  return {
    bar: visibleNavigationTabs(NAVIGATION_TAB_ORDER, hidden, []),
    selected: resolveSelectedNavigationTab(
      NAVIGATION_TAB_ORDER,
      selectableHiddenTabs(hidden),
      input.selected,
      [],
    ),
    highlighted: selectedNavigationTab(NAVIGATION_TAB_ORDER, input.selected, false, hidden, []),
  };
}

function toggle(saved: Preferences, tab: NavigationTab): Preferences {
  return { ...saved, ...fwaiToggleHiddenTab(saved, tab, []) };
}

describe("the fwai tab bar", () => {
  it("holds Threads, Messages, Inbox and Voice by default, not Pull requests, Issues or Usage", () => {
    expect(tabBar({ chatEnabled: true, selected: "threads" }).bar).toEqual([
      "threads",
      "messages",
      "inbox",
      "voice",
    ]);
    expect(tabBar({ chatEnabled: false, selected: "threads" }).bar).toEqual([
      "threads",
      "inbox",
      "voice",
    ]);
  });

  it("keeps a hidden tab opened from Settings selected, with Settings lit in the bar", () => {
    for (const tab of FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT) {
      const state = tabBar({ chatEnabled: true, selected: tab });
      expect(state.selected).toBe(tab);
      expect(state.highlighted).toBe("settings");
      expect(state.bar).not.toContain(tab);
    }
  });

  it("never brings a default-hidden tab back from a list an older version saved", () => {
    const saved: Preferences = { hiddenNavigationTabs: ["voice"], sharedSlotTab: "issues" };
    expect(tabBar({ saved, chatEnabled: true, selected: "threads" }).bar).toEqual([
      "threads",
      "messages",
      "inbox",
    ]);
  });

  it("shows a default-hidden tab once the user shows it, and hides it again", () => {
    const shown = toggle({ hiddenNavigationTabs: ["voice"] }, "usage");
    expect(shown.fwaiNavigationTabsVersion).toBe(1);
    expect(fwaiHiddenByHand(shown, []).toSorted()).toEqual(["issues", "pullRequests", "voice"]);
    expect(tabBar({ saved: shown, chatEnabled: true, selected: "threads" }).bar).toEqual([
      "threads",
      "messages",
      "inbox",
      "usage",
    ]);
    const hidden = toggle(shown, "usage");
    expect(tabBar({ saved: hidden, chatEnabled: true, selected: "threads" }).bar).toEqual([
      "threads",
      "messages",
      "inbox",
    ]);
  });

  it("gives Pull requests and Issues their shared slot when both are shown", () => {
    const saved = toggle(toggle({}, "pullRequests"), "issues");
    expect(tabBar({ saved, chatEnabled: false, selected: "issues" }).bar).toEqual([
      "threads",
      "inbox",
      "issues",
      "voice",
    ]);
    expect(tabBar({ saved, chatEnabled: false, selected: "threads" }).bar).toEqual([
      "threads",
      "inbox",
      "pullRequests",
      "voice",
    ]);
  });

  it("goes back to the defaults on Reset tabs", () => {
    const shown = toggle({}, "usage");
    const reset: Preferences = {
      ...shown,
      navigationTabOrder: [],
      hiddenNavigationTabs: [],
      ...FWAI_NAVIGATION_TABS_RESET,
    };
    expect(fwaiHiddenByHand(reset, [])).toEqual(FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT);
  });

  it("moves the selection to Threads when Messages is turned off while open", () => {
    expect(tabBar({ chatEnabled: false, selected: "messages" }).selected).toBe("threads");
  });

  it("leaves Inbox out in a stage without cloud environments", () => {
    const hidden = withFwaiTabsHidden(fwaiHiddenByHand(undefined, []), true, false);
    expect(hidden).toContain("inbox");
    expect(visibleNavigationTabs(NAVIGATION_TAB_ORDER, hidden, [])).not.toContain("inbox");
    expect(withFwaiTabsHidden(fwaiHiddenByHand(undefined, []), true, true)).not.toContain("inbox");
  });

  it("knows which tabs Settings opens", () => {
    expect(NAVIGATION_TAB_ORDER.filter(isFwaiSettingsTab)).toEqual([
      "pullRequests",
      "issues",
      "usage",
    ]);
    expect(isFwaiSettingsTab("inbox")).toBe(false);
  });
});
