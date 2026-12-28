// fwai: Settings → About, dev and staging builds only: which environment this is and the commit it
// runs. Prod shows nothing.
import { useGT } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { useFwaiRunningCommit } from "../desktopHotUpdate/desktopHotUpdateState";
import { fwaiAboutEnvironment } from "./aboutEnvironment.logic";

export function FwaiAboutEnvironmentRow() {
  const gt = useGT();
  const environment = fwaiAboutEnvironment(
    import.meta.env.VITE_T3CODE_FWAI_STAGE,
    useFwaiRunningCommit(),
  );
  if (environment === null) return null;
  return (
    <SettingsRow
      title={gt`Environment`}
      control={
        <code className="text-2xs font-medium text-muted-foreground">
          {environment.commit === null
            ? environment.label
            : `${environment.label} · ${environment.commit}`}
        </code>
      }
    />
  );
}
