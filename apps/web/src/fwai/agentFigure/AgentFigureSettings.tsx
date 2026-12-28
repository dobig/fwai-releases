import { T, useGT } from "gt-react";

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
        description={
          <T>Animated: after three minutes with nothing to do it shrinks to an icon and rests.</T>
        }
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
        description={<T>In the header, it is a small icon at the top right of a chat.</T>}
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
