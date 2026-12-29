// fwai: Settings entries for the tabs hidden from the tab bar by default (dobig/fwai_code#473),
// and Plugins while one of the account's own environments has them on.
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import type { ComponentProps } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { PullRequestGlyph } from "../../features/pull-requests/pullRequestGlyphs";
import { useSelectWorkspaceTab } from "../../features/layout/workspace/useSelectWorkspaceTab";
import { SettingsRow } from "../../features/settings/components/SettingsRow";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import {
  fwaiPluginEnvironmentIdsAtom,
  fwaiPluginsWaitingCountAtom,
} from "../plugins/pluginManagementState";
import { FWAI_SETTINGS_TAB_ENTRIES } from "./settingsTabEntries";

export { withoutTabsWithEntries } from "./settingsTabEntries";

type SettingsListRow = ComponentProps<typeof SettingsRow> & { readonly id: string };

/** The rows at the top of the Settings list, where upstream puts sections the bar has no room for. */
export function useFwaiSettingsTabRows(): SettingsListRow[] {
  const m = useMessages();
  const gt = useGT();
  const pluginsOn = useAtomValue(fwaiPluginEnvironmentIdsAtom).length > 0;
  const waiting = useAtomValue(fwaiPluginsWaitingCountAtom);
  const rows: SettingsListRow[] = FWAI_SETTINGS_TAB_ENTRIES.map((entry) => ({
    id: entry.target,
    icon: entry.icon,
    label: m(entry.label),
    target: entry.target,
  }));
  if (pluginsOn) {
    rows.push({
      id: "SettingsFwaiPlugins",
      icon: "puzzlepiece.extension",
      label: gt`Plugins`,
      ...(waiting > 0
        ? { value: gt`${{ count: waiting }} waiting`, valuePosition: "trailing" as const }
        : {}),
      target: "SettingsFwaiPlugins",
    });
  }
  return rows;
}

/**
 * Pull requests and Issues, opened as the workspace tabs they were, in the Settings slot like any
 * section the bar leaves out; their lists, filters and pages are upstream's, unchanged.
 */
export function FwaiPullsAndIssuesSettingsPage() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const selectTab = useSelectWorkspaceTab();
  return (
    <SettingsScreen title={gt`Pull requests and issues`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <SettingsRow
            icon={PullRequestGlyph.pullRequest}
            label={gt`Pull requests`}
            onPress={() => selectTab("pullRequests")}
          />
          <SettingsRow
            icon="git.issue"
            label={gt({ context: "screen title, list of issues" })`Issues`}
            onPress={() => selectTab("issues")}
          />
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
