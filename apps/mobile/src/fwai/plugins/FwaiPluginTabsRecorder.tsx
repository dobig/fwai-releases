// fwai: keeps the device's record of plugin tabs in step with what the environments push, so the
// next cold start or an offline environment shows the same bar. Renders nothing.
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { fwaiPluginTabEntriesAtom } from "./pluginState";
import { sameFwaiPluginTabs } from "./pluginTabsModel";

export function FwaiPluginTabsRecorder() {
  const entries = useAtomValue(fwaiPluginTabEntriesAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  // Until the stored record has loaded, the entries hold only what answered: saving would drop
  // the rest.
  const recorded =
    AsyncResult.isSuccess(preferences) && !preferences.waiting
      ? (preferences.value.fwaiPluginTabs ?? [])
      : null;
  const changed = recorded !== null && !sameFwaiPluginTabs(recorded, entries);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the plugin tabs to the device's preference store
  useEffect(() => {
    if (changed) void save({ fwaiPluginTabs: entries });
  }, [changed, entries, save]);
  return null;
}
