import { describe, expect, it } from "vite-plus/test";

import { SETTINGS_PAGE_TARGETS } from "../../features/settings/components/settings-page-targets";
import { FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT } from "../../fwaiFeatures";
import { FWAI_SETTINGS_TAB_ENTRIES, withoutTabsWithEntries } from "./settingsTabEntries";
describe("Settings entries for the tabs that left the bar", () => {
  it("lead to every one of them, from a page Settings rows can open", () => {
    expect(FWAI_SETTINGS_TAB_ENTRIES.flatMap((entry) => entry.tabs).toSorted()).toEqual(
      [...FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT].toSorted(),
    );
    for (const entry of FWAI_SETTINGS_TAB_ENTRIES) {
      expect(SETTINGS_PAGE_TARGETS).toContain(entry.target);
    }
  });

  it("open Pull requests and Issues from one page, and Usage from its own", () => {
    expect(FWAI_SETTINGS_TAB_ENTRIES.map((entry) => [entry.target, entry.tabs])).toEqual([
      ["SettingsFwaiPullsAndIssues", ["pullRequests", "issues"]],
      ["SettingsUsage", ["usage"]],
    ]);
  });

  it("leave out overflow rows for the tabs they already open", () => {
    const rows = withoutTabsWithEntries([{ id: "usage" }, { id: "issues" }, { id: "voice" }]);
    expect(rows.map((row) => row.id)).toEqual(["voice"]);
  });
});
