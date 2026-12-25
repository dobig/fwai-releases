import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChartNoAxesColumnIcon, ChevronDownIcon } from "lucide-react";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  FwaiPluginNavigationItems, // fwai:
  useFwaiPluginNavigationEntries, // fwai:
} from "../../fwai/plugins/FwaiPluginSidebarItems"; // fwai:

const NAVIGATION_ENTRY_ICONS = {
  pullRequests: PullRequestGlyph.pullRequest,
  issues: IssueGlyph.issue,
  usage: ChartNoAxesColumnIcon,
} as const;

export function SidebarNavigationSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const [hidden, setHidden] = useHiddenNavigationEntries();
  const visibleCount = OPTIONAL_NAVIGATION_ENTRIES.filter(
    (entry) => !hidden.includes(entry),
  ).length;
  const fwaiPlugins = useFwaiPluginNavigationEntries(); // fwai:
  const shownCount = visibleCount + fwaiPlugins.visible; // fwai:
  const totalCount = OPTIONAL_NAVIGATION_ENTRIES.length + fwaiPlugins.total; // fwai:
  return (
    <SettingsRow
      {...setting("navigation-entries")}
      devicePreference
      description={
        <T>
          Choose which links appear in the sidebar. Settings always stays visible. Saved on this
          device.
        </T>
      }
      resetAction={
        hidden.length > 0 || fwaiPlugins.hidden > 0 /* fwai: */ ? (
          <SettingResetButton
            ariaLabel={gt`Show all navigation entries`}
            onClick={fwaiPlugins.alsoReset(() => setHidden([]))} /* fwai: */
          />
        ) : null
      }
      control={
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between sm:w-44"
                aria-label={gt`Navigation entries: ${{ enabled: shownCount }} of ${{ total: totalCount }} on`} /* fwai: */
              />
            }
          >
            <T>
              <Var>{shownCount}</Var> of <Var>{totalCount /* fwai: */}</Var> on
            </T>
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {OPTIONAL_NAVIGATION_ENTRIES.map((entry) => {
              const Icon = NAVIGATION_ENTRY_ICONS[entry];
              const label = m(NAVIGATION_ENTRY_LABELS[entry]);
              return (
                <MenuCheckboxItem
                  key={entry}
                  indicatorPlacement="end"
                  checked={!hidden.includes(entry)}
                  onCheckedChange={(checked) =>
                    setHidden((current) =>
                      checked ? current.filter((value) => value !== entry) : [...current, entry],
                    )
                  }
                >
                  <span className="flex items-center gap-2">
                    <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span>{label}</span>
                  </span>
                </MenuCheckboxItem>
              );
            })}
            <FwaiPluginNavigationItems /* fwai: */ />
          </MenuPopup>
        </Menu>
      }
    />
  );
}
