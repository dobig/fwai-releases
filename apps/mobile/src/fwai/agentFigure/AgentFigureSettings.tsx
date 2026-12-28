import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { useAgentFigurePreferences } from "./agentFigurePreferences";

/** How the agent's figure looks on this phone, and where it is. */
export function AgentFigureSettings() {
  const { change, mode, place } = useAgentFigurePreferences();
  return (
    <SettingsSection
      title="Figure"
      footer="Animated, it falls asleep after three minutes with nothing to do and shrinks to an icon."
    >
      <SettingsSwitchRow
        icon="play.fill"
        label="Animated"
        value={mode === "live"}
        onValueChange={(on) => change({ mode: on ? "live" : "static" })}
      />
      <SettingsSwitchRow
        icon="eye.slash"
        label="Shrink to the header"
        value={place === "bar"}
        onValueChange={(on) => change({ place: on ? "bar" : "float" })}
      />
    </SettingsSection>
  );
}
