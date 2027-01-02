// fwai: Settings → General → Notifications, under Thread notifications.
import { useGT } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { Switch } from "../../components/ui/switch";

export function FwaiNotifyOnlyWhenNeededRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const onlyWhenNeeded = useScopedSettings((settings) => settings.notificationsOnlyWhenNeeded);
  const notificationsOff = useScopedSettings((settings) => settings.notificationMode === "off");
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...searchableSetting("notifications-only-when-needed")}
      description={gt`Approvals, questions and failures. Finished turns stay quiet.`}
      control={
        <Switch
          checked={onlyWhenNeeded}
          disabled={notificationsOff}
          onCheckedChange={(checked) =>
            updateSettings({ notificationsOnlyWhenNeeded: Boolean(checked) })
          }
          aria-label={gt`Only when a thread needs you`}
        />
      }
    />
  );
}
