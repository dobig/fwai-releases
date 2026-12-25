import { msg, type Msg } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import type { SettingsPageTarget } from "../../features/settings/components/settings-page-targets";
import { PullRequestGlyph } from "../../features/pull-requests/pullRequestGlyphs";
import type { FwaiSettingsTab } from "./inboxTabs";

interface SettingsTabEntry {
  readonly target: SettingsPageTarget;
  readonly icon: AppSymbolName;
  readonly label: string | Msg;
  /** The tabs it leads to. */
  readonly tabs: ReadonlyArray<FwaiSettingsTab>;
}

/**
 * fwai: the Settings rows for the tabs hidden by default (`FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT`),
 * shown whether or not the bar has them: one page leading to Pull requests and Issues, and Usage's
 * own Settings page.
 */
export const FWAI_SETTINGS_TAB_ENTRIES: ReadonlyArray<SettingsTabEntry> = [
  {
    target: "SettingsFwaiPullsAndIssues",
    icon: PullRequestGlyph.pullRequest,
    label: msg("Pull requests and issues"),
    tabs: ["pullRequests", "issues"],
  },
  {
    target: "SettingsUsage",
    icon: "chart.bar.xaxis",
    label: msg({ context: "settings row, provider usage limits" })`Usage`,
    tabs: ["usage"],
  },
];

/** Rows for tabs the bar has no room for, less those an entry above already opens. */
export function withoutTabsWithEntries<Row extends { readonly id: string }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> {
  const covered = FWAI_SETTINGS_TAB_ENTRIES.flatMap((entry) => entry.tabs);
  return rows.filter((row) => !covered.some((tab) => tab === row.id));
}
