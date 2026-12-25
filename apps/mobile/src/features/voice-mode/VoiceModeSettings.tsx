import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { NumberField } from "../../components/ui/NumberField";
import { SettingsChoiceRow } from "../settings/components/SettingsChoiceRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { voiceMode } from "./engine";
import type { MicMode } from "./nativeAudio";
import { useVoiceModeState } from "./VoiceModeScreen";

const MIC_MODES: ReadonlyArray<{
  readonly mode: MicMode;
  readonly label: string;
  readonly detail: string;
}> = [
  {
    mode: "headsetOnTurn",
    label: "Headset mic while talking",
    detail:
      "The headset stays in music mode, so its button works, and switches to its mic for a turn.",
  },
  { mode: "phone", label: "Always the phone's mic", detail: "The headset stays in music mode." },
  {
    mode: "headsetAlways",
    label: "Always the headset mic",
    detail: "iOS then treats the headset button as a call button; voice mode does not get it.",
  },
];

/** Voice mode's own settings, under Settings → Microphone & voice once the tab is on. */
export function VoiceModeSettings() {
  const { settings } = useVoiceModeState();
  return (
    <View className="gap-3">
      <SettingsSection title="Announcements">
        <SettingsSwitchRow
          icon="bell.badge"
          label="Read out every session"
          subtitle="Off: only the current session is read out; news from the others goes to the inbox with a short hint."
          value={settings.announceAll}
          onValueChange={(announceAll) => voiceMode.updateSettings({ announceAll })}
        />
      </SettingsSection>
      <SettingsSection title="Replies">
        <SettingsSwitchRow
          icon="arrow.turn.left.up"
          label="Listen for a reply"
          subtitle="After news is read out, the mic opens for a few seconds so you can answer it."
          value={settings.followup}
          onValueChange={(followup) => voiceMode.updateSettings({ followup })}
        />
        <NumberField
          label="Reply window"
          min={1}
          max={10}
          formatValue={(value) => `${value} s`}
          value={settings.followupSeconds}
          disabled={!settings.followup}
          onValueChange={(followupSeconds) => voiceMode.updateSettings({ followupSeconds })}
        />
        <SettingsSwitchRow
          icon="iphone"
          label="Works with the screen locked"
          subtitle="Keeps the phone's mic open while idle; iOS shows the mic indicator."
          value={settings.lockScreen}
          onValueChange={(lockScreen) => voiceMode.updateSettings({ lockScreen })}
        />
      </SettingsSection>
      <SettingsSection title="Headset">
        {MIC_MODES.map((option, index) => (
          <SettingsChoiceRow
            key={option.mode}
            label={option.label}
            description={option.detail}
            separated={index > 0}
            selected={settings.micMode === option.mode}
            onPress={() => voiceMode.updateSettings({ micMode: option.mode })}
          />
        ))}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        Headset: one press talks, two read the inbox, three replay the last one.
      </Text>
    </View>
  );
}
