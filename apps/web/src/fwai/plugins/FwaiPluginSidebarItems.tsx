// fwai: enabled plugins as sidebar utility buttons, and their show/hide items in Settings →
// Navigation. Hiding is per device, like upstream's optional entries.
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { ComponentType, ReactNode } from "react";

import { isSidebarUtilityPage } from "../../components/sidebar/mainAppLocation";
import { MenuCheckboxItem, MenuSeparator } from "../../components/ui/menu";
import { useSidebarMobile } from "../../components/ui/sidebar";
import { FwaiPluginIcon } from "./fwaiPluginIcons";
import { fwaiOpenablePluginsAtom, fwaiPluginPath, useHiddenFwaiPluginTabs } from "./pluginState";

/** Hidden on utility pages (plugin pages too), where the sidebar footer shows Back. */
export function FwaiPluginSidebarItems(props: {
  readonly Item: ComponentType<{ icon: ReactNode; label: string; onClick: () => void }>;
}) {
  const navigate = useNavigate();
  const plugins = useAtomValue(fwaiOpenablePluginsAtom);
  const [hidden] = useHiddenFwaiPluginTabs();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const onUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const { Item } = props;
  if (onUtilityPage) return null;
  return plugins
    .filter((entry) => !hidden.includes(entry.tabId))
    .map((entry) => {
      return (
        <Item
          key={entry.tabId}
          icon={<FwaiPluginIcon icon={entry.plugin.manifest?.icon} />}
          label={entry.label}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            void navigate(fwaiPluginPath(entry.environmentId, entry.plugin.id));
          }}
        />
      );
    });
}

/** Plugin entries in Settings → Navigation's count and its reset. */
export function useFwaiPluginNavigationEntries() {
  const plugins = useAtomValue(fwaiOpenablePluginsAtom);
  const [hidden, setHidden] = useHiddenFwaiPluginTabs();
  const hiddenCount = plugins.filter((entry) => hidden.includes(entry.tabId)).length;
  return {
    total: plugins.length,
    visible: plugins.length - hiddenCount,
    hidden: hiddenCount,
    alsoReset: (reset: () => void) => () => {
      reset();
      setHidden([]);
    },
  };
}

export function FwaiPluginNavigationItems() {
  const plugins = useAtomValue(fwaiOpenablePluginsAtom);
  const [hidden, setHidden] = useHiddenFwaiPluginTabs();
  if (plugins.length === 0) return null;
  return (
    <>
      <MenuSeparator />
      {plugins.map((entry) => {
        return (
          <MenuCheckboxItem
            key={entry.tabId}
            indicatorPlacement="end"
            checked={!hidden.includes(entry.tabId)}
            onCheckedChange={(checked) =>
              setHidden((current) =>
                checked
                  ? current.filter((value) => value !== entry.tabId)
                  : [...current, entry.tabId],
              )
            }
          >
            <span className="flex items-center gap-2">
              <FwaiPluginIcon
                icon={entry.plugin.manifest?.icon}
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span>{entry.label}</span>
            </span>
          </MenuCheckboxItem>
        );
      })}
    </>
  );
}
