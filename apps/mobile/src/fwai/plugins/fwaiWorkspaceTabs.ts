// fwai: the workspace's tabs with the plugin tabs there are now, and the one lookup for a tab's
// title and icon, a plugin's included, for every place a tab is drawn or named.
import { isFwaiPluginTab } from "@t3tools/client-runtime/fwai/plugins/tabs";
import { useMessages } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import {
  NAVIGATION_TAB_ORDER,
  type NavigationTab,
} from "../../features/layout/workspace/navigation-tab-order";
import {
  NAVIGATION_TAB_ICONS,
  WORKSPACE_TAB_LABELS,
} from "../../features/layout/workspace/navigation-tabs";
import { appAtomRegistry } from "../../state/atom-registry";
import { fwaiPluginTabIdsAtom, useFwaiPluginTabIds, useFwaiPluginTabs } from "./pluginState";
import { fwaiPluginTabLabel, fwaiPluginTabSymbol } from "./pluginTabPresentation";
import type { FwaiPluginTab } from "./pluginTabsModel";

/** Read when a native callback runs, so it finds a plugin tab selected since the last render. */
export const FWAI_WORKSPACE_TAB_ORDER = {
  find: (predicate: (tab: NavigationTab) => boolean | undefined): NavigationTab | undefined =>
    [...NAVIGATION_TAB_ORDER, ...appAtomRegistry.get(fwaiPluginTabIdsAtom)].find(
      (tab) => predicate(tab) === true,
    ),
};

export function workspaceTabLabel(
  tab: NavigationTab,
  m: ReturnType<typeof useMessages>,
  pluginTabs: ReadonlyArray<FwaiPluginTab>,
): string {
  return isFwaiPluginTab(tab) ? fwaiPluginTabLabel(tab, pluginTabs) : m(WORKSPACE_TAB_LABELS[tab]);
}

export function navigationTabIcon(
  tab: NavigationTab,
  pluginTabs: ReadonlyArray<FwaiPluginTab>,
): Extract<AppSymbolName, string> {
  return isFwaiPluginTab(tab) ? fwaiPluginTabSymbol(tab, pluginTabs) : NAVIGATION_TAB_ICONS[tab];
}

/** `workspaceTabLabel` and `navigationTabIcon` bound to the current plugin tabs. */
export function useWorkspaceTabPresentation() {
  const m = useMessages();
  const pluginTabs = useFwaiPluginTabs();
  return {
    pluginTabs,
    pluginTabIds: useFwaiPluginTabIds(),
    label: (tab: NavigationTab) => workspaceTabLabel(tab, m, pluginTabs),
    icon: (tab: NavigationTab) => navigationTabIcon(tab, pluginTabs),
  };
}
