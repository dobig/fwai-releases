import {
  NAVIGATION_TAB_ORDER,
  resolveHiddenNavigationTabs,
  toggleNavigationTabVisibility,
  type AvailablePluginTabs,
  type NavigationTab,
} from "../../features/layout/workspace/navigation-tab-order";
import type { Preferences } from "../../persistence/mobile-preferences";
import { FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT } from "../../fwaiFeatures";
import { withChatTabHidden } from "../chat/chatTab";
import { withFocusTabHidden } from "../focus/focusTabs";

export type FwaiSettingsTab = (typeof FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT)[number];

/** Tabs Settings opens too, whether or not the bar shows them. */
export function isFwaiSettingsTab(tab: unknown): tab is FwaiSettingsTab {
  return FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT.some((candidate) => candidate === tab);
}

/**
 * `fwaiNavigationTabsVersion` once the hidden list names the default-hidden tabs itself. Before,
 * an older version saved it, or nobody did, and the default-hidden tabs count as hidden.
 */
export const FWAI_NAVIGATION_TABS_VERSION = 1;

type TabPreferences = Pick<Preferences, "hiddenNavigationTabs" | "fwaiNavigationTabsVersion">;

/**
 * fwai: the sections hidden by hand in Navigation tabs, with Pull requests, Issues and Usage
 * hidden until the user shows them there. A list saved before they were hidden by default never
 * brings them back into the bar.
 */
export function fwaiHiddenByHand(
  saved: TabPreferences | undefined,
  availablePluginTabs: AvailablePluginTabs,
): ReadonlyArray<NavigationTab> {
  const hidden = resolveHiddenNavigationTabs(saved?.hiddenNavigationTabs, availablePluginTabs);
  return (saved?.fwaiNavigationTabsVersion ?? 0) >= FWAI_NAVIGATION_TABS_VERSION
    ? hidden
    : [...new Set([...hidden, ...FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT])];
}

/** The preferences that show or hide a tab from Navigation tabs. */
export function fwaiToggleHiddenTab(
  current: TabPreferences,
  tab: NavigationTab,
  availablePluginTabs: AvailablePluginTabs,
) {
  return {
    hiddenNavigationTabs: toggleNavigationTabVisibility(
      fwaiHiddenByHand(current, availablePluginTabs),
      tab,
      availablePluginTabs,
    ),
    fwaiNavigationTabsVersion: FWAI_NAVIGATION_TABS_VERSION,
  };
}

/** Reset tabs brings back the defaults, Pull requests, Issues and Usage hidden. */
export const FWAI_NAVIGATION_TABS_RESET = { fwaiNavigationTabsVersion: undefined };

/**
 * fwai: the tabs the bar leaves out besides those hidden by hand: Messages waits for its switch,
 * Inbox for a stage with cloud environments, Focus for its Labs switch in a dev or Preview build.
 */
export function withFwaiTabsHidden(
  hidden: ReadonlyArray<NavigationTab>,
  chatEnabled: boolean,
  inboxEnabled: boolean,
  focusEnabled = false,
): ReadonlyArray<NavigationTab> {
  const withChat = withFocusTabHidden(withChatTabHidden(hidden, chatEnabled), focusEnabled);
  const result: ReadonlyArray<NavigationTab> =
    inboxEnabled || withChat.includes("inbox") ? withChat : [...withChat, "inbox"];
  // The bar keeps one tab: older choices, or Voice and Messages turned off, could leave it empty.
  return NAVIGATION_TAB_ORDER.every((tab) => result.includes(tab))
    ? result.filter((tab) => tab !== "threads")
    : result;
}

/** The hidden tabs the selection must leave: a tab opened from Settings stays selectable. */
export function selectableHiddenTabs(
  hidden: ReadonlyArray<NavigationTab>,
): ReadonlyArray<NavigationTab> {
  return hidden.filter((tab) => !isFwaiSettingsTab(tab));
}
