// fwai: Settings → Agent's "Use Agent as home page" (dobig/fwai_code#757), saved on this device.
import { useMessages } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";
import { useAgentHomeSwitch } from "./agentHome";
import { AGENT_TAB_COPY } from "./agentTabCopy";
import { useAgentTabAccount } from "./agentTabState";

/** Only for a signed-in account: without one, a launch never opens the agent. */
export function FwaiAgentHomeSetting() {
  if (useAgentTabAccount() !== "signedIn") return null;
  return <HomeSettingRow />;
}

function HomeSettingRow() {
  const m = useMessages();
  const [enabled, setEnabled] = useAgentHomeSwitch();
  return (
    <SettingsRow
      title={m(AGENT_TAB_COPY.homeSetting)}
      devicePreference
      control={
        <Switch
          aria-label={m(AGENT_TAB_COPY.homeSetting)}
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(checked)}
        />
      }
    />
  );
}
