// fwai: the professional mode switch in Settings → General, and the same choice on the Welcome page.
import { T, useGT } from "gt-react";
import { useId } from "react";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { Checkbox } from "../../components/ui/checkbox";
import { Switch } from "../../components/ui/switch";
import { updateClientSettings } from "../../hooks/useSettings";
import { useProfessionalMode, useProfessionalModeLoaded } from "./professionalMode";

const setProfessionalMode = (enabled: boolean) =>
  void updateClientSettings({ fwaiProfessionalMode: enabled });

export function ProfessionalModeSettingsSection() {
  const gt = useGT();
  const row = useSearchableSetting()("professional-mode");
  const enabled = useProfessionalMode();
  return (
    <SettingsSection id="interface" title={gt`Interface`}>
      <SettingsRow
        {...row}
        description={<T>Show projects, branches, the terminal and other developer features.</T>}
        resetAction={
          enabled ? (
            <SettingResetButton
              ariaLabel={gt`Reset professional mode to default`}
              onClick={() => setProfessionalMode(false)}
            />
          ) : null
        }
        control={
          <Switch
            checked={enabled}
            onCheckedChange={(checked) => setProfessionalMode(Boolean(checked))}
            aria-label={row.title}
          />
        }
      />
    </SettingsSection>
  );
}

export function WelcomeProfessionalModeOption() {
  const id = useId();
  const enabled = useProfessionalMode();
  const loaded = useProfessionalModeLoaded();
  return (
    <label htmlFor={id} className="mt-6 flex items-start gap-3 text-sm">
      <Checkbox
        id={id}
        className="mt-0.5"
        checked={enabled}
        disabled={!loaded}
        onCheckedChange={(checked) => setProfessionalMode(Boolean(checked))}
      />
      <span>
        <span className="block font-medium text-foreground">
          <T>Enable professional mode</T>
        </span>
        <span className="block text-xs text-muted-foreground">
          <T>Show projects, branches, the terminal and other developer features.</T>
        </span>
      </span>
    </label>
  );
}
