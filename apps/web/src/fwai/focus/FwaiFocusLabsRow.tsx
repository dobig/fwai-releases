// fwai: Focus's switch in Settings → Labs, kept on this device. Builds without Focus show no row.
import { useMessages } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { Switch } from "../../components/ui/switch";
import { FWAI_FOCUS } from "../../fwaiFeatures";
import { FOCUS_COPY } from "./focusCopy";
import { useFocusSwitch } from "./focusSetting";

const FOCUS_SETTING_ID = "focus-view";

export function FwaiFocusLabsRow() {
  if (!FWAI_FOCUS) return null;
  return <FocusSwitchRow />;
}

function FocusSwitchRow() {
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const [enabled, setEnabled] = useFocusSwitch();
  return (
    <SettingsRow
      {...searchableSetting(FOCUS_SETTING_ID)}
      devicePreference
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label={m(FOCUS_COPY.title)}
        />
      }
    />
  );
}
