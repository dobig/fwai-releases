import { AGENT_FIGURE_MENU } from "@t3tools/client-runtime/fwai/guides/fwaiBotGuide";
import { useGT, useMessages } from "gt-react-native";

import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { useAgentFigurePreferences } from "./agentFigurePreferences";

/** How the agent's figure looks on this phone, and where it is. */
export function AgentFigureSettings() {
  const gt = useGT();
  const m = useMessages();
  const { change, mode, place } = useAgentFigurePreferences();
  return (
    <SettingsSection title={gt`Figure`}>
      <SettingsSwitchRow
        icon="play.fill"
        label={gt`Animated`}
        value={mode === "live"}
        onValueChange={(on) => change({ mode: on ? "live" : "static" })}
      />
      <SettingsSwitchRow
        icon="eye.slash"
        label={m(AGENT_FIGURE_MENU.shrink)}
        value={place === "bar"}
        onValueChange={(on) => change({ place: on ? "bar" : "float" })}
      />
    </SettingsSection>
  );
}
