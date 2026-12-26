// fwai: Settings → Plugins and its search row exist only while one of the account's own live
// environments has Labs → Plugins on; otherwise settings look as they did before plugins.
import { useAtomValue } from "@effect/atom-react";

import {
  type FwaiSettingsSearchAvailability,
  fwaiSettingsPathAvailable,
} from "../../components/settings/fwai/settingsSections";
import type { SettingsPath } from "../../components/settings/settingsSearch";
import { fwaiPluginEnvironmentIdsAtom } from "./pluginState";

export function useFwaiSettingsSearchAvailability(): FwaiSettingsSearchAvailability {
  return { fwaiPluginsOn: useAtomValue(fwaiPluginEnvironmentIdsAtom).length > 0 };
}

/** Whether a settings page is shown in the nav. */
export function useFwaiSettingsPathShown(): (path: SettingsPath) => boolean {
  const availability = useFwaiSettingsSearchAvailability();
  return (path) => fwaiSettingsPathAvailable(path, availability);
}
