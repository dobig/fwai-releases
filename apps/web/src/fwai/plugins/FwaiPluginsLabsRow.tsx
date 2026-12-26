// fwai: Labs → Plugins, the plugin system's switch for the environment Labs is showing. It belongs
// to the environment, so every client connected to it follows.
import { useGT } from "gt-react";

import { ScopedSwitch } from "../../components/settings/ScopedSwitch";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";

export function FwaiPluginsLabsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("plugins-labs")}
      settingKeys={["fwaiPluginsEnabled"]}
      description={gt`Small apps that open from the sidebar; turning this off hides them and keeps their data.`}
      control={
        <ScopedSwitch
          settingKeys={["fwaiPluginsEnabled"]}
          checked={settings.fwaiPluginsEnabled}
          onCheckedChange={(checked) => updateSettings({ fwaiPluginsEnabled: Boolean(checked) })}
          aria-label={gt`Plugins`}
        />
      }
    />
  );
}
