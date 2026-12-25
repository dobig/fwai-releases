// fwai: the Focus switch in Labs, on this device only and off until turned on. Builds other than
// dev and Preview never show it.
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";

import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { FOCUS_AVAILABLE } from "./focusAvailability";
import { FWAI_FOCUS_TAB_LABEL } from "./focusCopy";

export function FwaiFocusLabsSection() {
  if (!FOCUS_AVAILABLE) return null;
  return <FocusSwitch />;
}

function FocusSwitch() {
  const m = useMessages();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const enabled = AsyncResult.isSuccess(preferences) && preferences.value.fwaiFocusEnabled === true;
  return (
    <SettingsSection>
      <SettingsSwitchRow
        icon="target"
        label={m(FWAI_FOCUS_TAB_LABEL)}
        value={enabled}
        onValueChange={(value) => {
          void savePreferences({ fwaiFocusEnabled: value });
        }}
      />
    </SettingsSection>
  );
}
