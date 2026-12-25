// fwai: the Voice tab switch and its settings, at the top of Settings > Voice.
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { voiceModeAvailable } from "./availability";
import { VoiceModeSettings } from "./VoiceModeSettings";

export function VoiceModeSettingsSection() {
  const gt = useGT();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const enabled =
    AsyncResult.isSuccess(preferencesResult) && preferencesResult.value.voiceModeEnabled === true;
  if (!voiceModeAvailable()) return null;
  return (
    <>
      <SettingsSection title={gt`Voice mode`}>
        <SettingsSwitchRow
          icon="mic"
          label={gt`Voice tab`}
          value={enabled}
          disabled={!ready}
          onValueChange={(value) => savePreferences({ voiceModeEnabled: value })}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Talk to your threads on every connected computer: hear when they finish or ask something,
          and answer, approve or switch by voice, also with the screen locked and from headset
          buttons.
        </T>
      </Text>
      {enabled ? <VoiceModeSettings /> : null}
    </>
  );
}
