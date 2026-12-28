// fwai: a plugin tab's title and icon wherever a tab is drawn: the bars, the Settings overflow
// rows and Navigation tabs. A tab no longer listed keeps its plugin id as its title.
import {
  type FwaiPluginTabId,
  parseFwaiPluginTab,
} from "@t3tools/client-runtime/fwai/plugins/tabs";

import { fwaiPluginAndroidIcon, fwaiPluginSymbol } from "./fwaiPluginIcons";
import type { FwaiPluginTab } from "./pluginTabsModel";

const find = (tab: FwaiPluginTabId, tabs: ReadonlyArray<FwaiPluginTab>) =>
  tabs.find((candidate) => candidate.tabId === tab);

export const fwaiPluginTabLabel = (tab: FwaiPluginTabId, tabs: ReadonlyArray<FwaiPluginTab>) =>
  find(tab, tabs)?.label ?? parseFwaiPluginTab(tab)?.pluginId ?? tab;

export const fwaiPluginTabSymbol = (tab: FwaiPluginTabId, tabs: ReadonlyArray<FwaiPluginTab>) =>
  fwaiPluginSymbol(find(tab, tabs)?.icon);

export const fwaiPluginTabAndroidIcon = (
  tab: FwaiPluginTabId,
  tabs: ReadonlyArray<FwaiPluginTab>,
) => fwaiPluginAndroidIcon(find(tab, tabs)?.icon);
