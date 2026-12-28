// fwai: what the native tab bars need to draw a plugin tab, keyed by its `plugin:<env>:<id>` tab:
// iOS's sidebar bar takes a title and an SF Symbol, Android's bar the name of a drawable it ships.
import { isFwaiPluginTab } from "@t3tools/client-runtime/fwai/plugins/tabs";

import {
  fwaiPluginTabAndroidIcon,
  fwaiPluginTabLabel,
  fwaiPluginTabSymbol,
} from "./pluginTabPresentation";
import type { FwaiPluginTab } from "./pluginTabsModel";

export function fwaiNativeTabMetadata(
  tabs: ReadonlyArray<string>,
  pluginTabs: ReadonlyArray<FwaiPluginTab>,
): Readonly<Record<string, { readonly title: string; readonly symbol: string }>> {
  return Object.fromEntries(
    tabs.filter(isFwaiPluginTab).map((tab) => [
      tab,
      {
        title: fwaiPluginTabLabel(tab, pluginTabs),
        symbol: fwaiPluginTabSymbol(tab, pluginTabs),
      },
    ]),
  );
}

export function fwaiNativeTabIcons(
  tabs: ReadonlyArray<string>,
  pluginTabs: ReadonlyArray<FwaiPluginTab>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    tabs.filter(isFwaiPluginTab).map((tab) => [tab, fwaiPluginTabAndroidIcon(tab, pluginTabs)]),
  );
}
