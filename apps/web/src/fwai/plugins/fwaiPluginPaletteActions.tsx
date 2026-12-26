// fwai: "Open plugin: <name>" for each enabled plugin, and "Manage plugins".
import type { AnyRouter } from "@tanstack/react-router";
import type { GT } from "gt-react";
import { PuzzleIcon } from "lucide-react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
} from "../../components/CommandPalette.logic";
import { FwaiPluginIcon } from "./fwaiPluginIcons";
import { FWAI_PLUGIN_SETTINGS_PATH } from "./fwaiPluginSettingsPath";
import { type FwaiPluginEntry, fwaiPluginPath } from "./pluginState";

export function fwaiPluginPaletteActions(
  gt: GT,
  input: {
    readonly plugins: ReadonlyArray<FwaiPluginEntry>;
    readonly canManage: boolean;
    readonly navigate: AnyRouter["navigate"];
  },
): ReadonlyArray<CommandPaletteActionItem> {
  const actions: Array<CommandPaletteActionItem> = input.plugins.map((entry) => {
    const name = entry.label;
    return {
      kind: "action",
      value: `action:open-plugin:${entry.tabId}`,
      searchTerms: ["plugin", "open", entry.label, entry.plugin.id],
      title: gt`Open plugin: ${{ name }}`,
      icon: <FwaiPluginIcon icon={entry.plugin.manifest?.icon} className={ITEM_ICON_CLASS} />,
      run: async () => {
        await input.navigate(fwaiPluginPath(entry.environmentId, entry.plugin.id));
      },
    };
  });
  if (input.canManage) {
    actions.push({
      kind: "action",
      value: "action:manage-plugins",
      searchTerms: ["plugins", "manage", "install", "approve", "update", "extensions"],
      title: gt`Manage plugins`,
      icon: <PuzzleIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await input.navigate({ to: FWAI_PLUGIN_SETTINGS_PATH });
      },
    });
  }
  return actions;
}
