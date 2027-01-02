import { useGT } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import {
  setAgentFigureMode,
  setAgentFigurePlace,
  useAgentFigureMode,
  useAgentFigurePlace,
} from "./agentFigurePlace";

/** How the agent's figure looks on this device, and where it is. */
export function AgentFigureSettings() {
  const gt = useGT();
  const mode = useAgentFigureMode();
  const place = useAgentFigurePlace();
  return (
    <>
      <SettingsRow
        title={gt`Figure`}
        control={
          <ToggleGroup
            aria-label={gt`Figure`}
            value={[mode]}
            onValueChange={([next]) => {
              if (next === "live" || next === "static") setAgentFigureMode(next);
            }}
          >
            <Toggle value="live">{gt`Animated`}</Toggle>
            <Toggle value="static">{gt`Still`}</Toggle>
          </ToggleGroup>
        }
      />
      <SettingsRow
        title={gt`Where it shows`}
        control={
          <ToggleGroup
            aria-label={gt`Where it shows`}
            value={[place]}
            onValueChange={([next]) => {
              if (next === "float" || next === "bar") setAgentFigurePlace(next);
            }}
          >
            <Toggle value="float">{gt`On screen`}</Toggle>
            <Toggle value="bar">{gt`In the header`}</Toggle>
          </ToggleGroup>
        }
      />
    </>
  );
}
