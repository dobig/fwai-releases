// fwai: Settings entries for the tabs hidden from the tab bar by default (dobig/fwai_code#473).
import { useGT, useMessages } from "gt-react-native";
import type { ComponentProps } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { PullRequestGlyph } from "../../features/pull-requests/pullRequestGlyphs";
import { useSelectWorkspaceTab } from "../../features/layout/workspace/useSelectWorkspaceTab";
import { SettingsRow } from "../../features/settings/components/SettingsRow";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { FWAI_SETTINGS_TAB_ENTRIES } from "./settingsTabEntries";

export { withoutTabsWithEntries } from "./settingsTabEntries";

type SettingsListRow = ComponentProps<typeof SettingsRow> & { readonly id: string };

/** The rows at the top of the Settings list, where upstream puts sections the bar has no room for. */
export function useFwaiSettingsTabRows(): SettingsListRow[] {
  const m = useMessages();
  return FWAI_SETTINGS_TAB_ENTRIES.map((entry) => ({
    id: entry.target,
    icon: entry.icon,
    label: m(entry.label),
    target: entry.target,
  }));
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
