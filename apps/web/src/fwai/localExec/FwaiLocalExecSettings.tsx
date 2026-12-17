// fwai: Settings → Cloud environment, desktop only: whether cloud environments may run commands
// on this computer, what runs now, and the local audit log. Read from and written to this
// computer's own local server (`fwai.localDevice.*`), never the cloud.
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { plural, part, useGT } from "gt-react";
import { useState } from "react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { fwaiLocalExec, fwaiLocalTarget } from "./localExecState";

const QUIET = { reportFailure: false } as const;

export function FwaiLocalExecSettings() {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  if (typeof window === "undefined" || !window.desktopBridge || environmentId === null) return null;
  return <Rows environmentId={environmentId} />;
}

function Rows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const result = useAtomValue(fwaiLocalTarget.localDevice({ environmentId, input: {} }));
  const canSet = useAtomValue(fwaiLocalExec.setLocalExecEnabled.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(fwaiLocalExec.setLocalExecEnabled, QUIET);
  const auditList = useAtomCommand(fwaiLocalExec.auditList, QUIET);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, QUIET);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!AsyncResult.isSuccess(result)) return null;
  const state = result.value;
  const count = state.runningExecutions;
  const title = gt`Allow cloud environments to run commands on this computer`;

  const toggle = async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    const outcome = await setEnabled({ environmentId, input: { enabled } });
    setSaving(false);
    if (outcome._tag === "Failure") setError(gt`Could not change this setting.`);
  };

  const showLog = async () => {
    setError(null);
    const listed = await auditList({ environmentId, input: { limit: 1 } });
    if (listed._tag === "Failure") {
      setError(gt`Could not open the log file.`);
      return;
    }
    if (listed.value.entries.length === 0) {
      setError(gt`No cloud commands have run on this computer yet.`);
      return;
    }
    const opened = await openInEditor({
      environmentId,
      input: { cwd: listed.value.path, editor: "file-manager", position: {}, reveal: true },
    });
    if (opened._tag === "Failure") setError(gt`Could not open the log file.`);
  };

  return (
    <>
      <SettingsRow
        title={title}
        description={
          count > 0
            ? gt`${plural(
                { count },
                {
                  one: "A command from your cloud environment is running here now.",
                  other: part`${{ count }} commands from your cloud environment are running here now.`,
                },
              )}`
            : gt`Your cloud environment's agents can run commands here, such as local tests. You approve each one unless the thread runs with full access.`
        }
        status={count > 0 ? gt({ context: "local command status" })`Running` : null}
        control={
          <Switch
            checked={state.status.enabled}
            disabled={saving || !canSet}
            aria-label={title}
            onCheckedChange={(checked) => void toggle(Boolean(checked))}
          />
        }
      />
      <SettingsRow
        title={gt`Local command log`}
        description={
          error !== null ? (
            <span role="alert">{error}</span>
          ) : (
            gt`Every command a cloud environment runs here is recorded on this computer, where the cloud cannot change it.`
          )
        }
        control={
          <Button size="sm" variant="outline" onClick={() => void showLog()}>
            {gt`Show log file`}
          </Button>
        }
      />
    </>
  );
}
