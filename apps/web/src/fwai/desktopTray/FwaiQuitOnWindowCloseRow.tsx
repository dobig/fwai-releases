// fwai: Settings → Maintenance → Background activity, Windows and Linux desktop only: whether
// closing the last window quits the app or leaves it in the tray. Saved by the desktop
// main process on this computer.
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";

export function FwaiQuitOnWindowCloseRow() {
  const gt = useGT();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.fwaiTray;
  const [quitOnWindowClose, setQuitOnWindowClose] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the preference the desktop main process keeps
  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    bridge.getWindowCloseBehavior().then(
      (behavior) => {
        if (!cancelled && behavior.supported) setQuitOnWindowClose(behavior.quitOnWindowClose);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  if (!bridge || quitOnWindowClose === null) return null;
  const title = gt`Quit fwai when its window closes`;

  const change = (next: boolean) => {
    setSaving(true);
    setFailed(false);
    bridge.setQuitOnWindowClose(next).then(
      () => {
        setQuitOnWindowClose(next);
        setSaving(false);
      },
      () => {
        setFailed(true);
        setSaving(false);
      },
    );
  };

  return (
    <SettingsRow
      title={title}
      description={
        failed ? (
          <span role="alert">{gt`Could not change this setting.`}</span>
        ) : (
          gt`When off, fwai keeps running in the system tray after you close its window, so folder sync and commands from your cloud environment carry on. Quit it from the tray icon.`
        )
      }
      control={
        <Switch
          checked={quitOnWindowClose}
          disabled={saving}
          aria-label={title}
          onCheckedChange={(checked) => change(Boolean(checked))}
        />
      }
    />
  );
}
