import { useAtomValue } from "@effect/atom-react";
import { joinSentences } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  VAULT_SYNC_JOIN_CHOICE_DESCRIPTION,
  VAULT_SYNC_JOIN_CHOICE_LABEL,
  VAULT_SYNC_NOTICE,
  VAULT_SYNC_STATE_PRESENTATION,
  vaultSyncActions,
  vaultSyncConfirmations,
  vaultSyncEnvironmentRows,
  vaultSyncPendingLabel,
  vaultSyncProblemMessage,
  vaultSyncShared,
  type VaultSyncAction,
  type VaultSyncConfirmation,
} from "@t3tools/client-runtime/vault";
import type { EnvironmentId, VaultSyncState, VaultSyncStatus } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { failureCopy } from "~/fwai/knownCopy";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const STATE_BADGES = {
  unavailable: "secondary",
  off: "secondary",
  waiting: "info",
  on: "success",
  needs_rejoin: "warning",
} as const satisfies Record<VaultSyncState, string>;

async function confirmSync(confirmation: VaultSyncConfirmation): Promise<boolean> {
  const prompt = `${confirmation.title}\n${confirmation.message}`;
  return (
    (await requestConfirmDialog(prompt, {
      variant: confirmation.destructive ? "destructive" : "default",
    })) ?? window.confirm(prompt)
  );
}

/** Sync of one environment's vault through fwai Connect. The environment does all the crypto. */
export function SecretsSyncSection({
  environmentId,
  onEntriesChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly onEntriesChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const options = { reportFailure: false };
  const readStatus = useAtomCommand(serverEnvironment.vaultSyncStatus, options);
  const join = useAtomCommand(serverEnvironment.joinVaultSync, options);
  const leave = useAtomCommand(serverEnvironment.leaveVaultSync, options);
  const turnOff = useAtomCommand(serverEnvironment.turnOffVaultSync, options);
  const rotate = useAtomCommand(serverEnvironment.rotateVaultSyncKey, options);
  const revoke = useAtomCommand(serverEnvironment.revokeVaultSyncEnvironment, options);
  const canManage = useAtomValue(serverEnvironment.joinVaultSync.permissionAtom(environmentId));
  const { environments } = useEnvironments();
  const [status, setStatus] = useState<VaultSyncStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<VaultSyncAction | null>(null);

  const applyStatus = (result: AtomCommandResult<VaultSyncStatus, unknown>) => {
    if (result._tag === "Success") {
      setStatus(result.value);
      setError(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(failureCopy(squashAtomCommandFailure(result), m, gt`Could not read sync status.`));
    }
  };
  const applyOnOpen = useEffectEvent(applyStatus);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the sync status from the chosen environment when it is shown
  useEffect(() => {
    void readStatus({ environmentId, input: undefined }).then(applyOnOpen);
  }, [readStatus, environmentId]);

  const run = async (
    action: VaultSyncAction,
    failureTitle: string,
    call: () => Promise<AtomCommandResult<VaultSyncStatus, unknown>>,
  ) => {
    setBusy(action);
    const result = await call();
    setBusy(null);
    if (result._tag === "Success") {
      setStatus(result.value);
      setError(null);
      onEntriesChanged();
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: failureCopy(squashAtomCommandFailure(result), m, gt`Try again.`),
      });
    }
  };
  const target = { environmentId, input: undefined };

  const labelOf = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.label;
  const translated = (confirmation: VaultSyncConfirmation): VaultSyncConfirmation => ({
    ...confirmation,
    title: m(confirmation.title),
    message: m(confirmation.message),
  });
  const actions = status === null ? [] : vaultSyncActions(status.state);
  const disabled = !canManage || busy !== null;
  const presentation = status === null ? null : VAULT_SYNC_STATE_PRESENTATION[status.state];

  return (
    <SettingsSection {...searchableSetting("secrets-sync")}>
      {error !== null ? (
        <SettingsRow title={gt`Could not read sync status`} description={error} />
      ) : status === null || presentation === null ? null : (
        <>
          <SettingsRow
            title={
              <span className="flex items-center gap-2">
                {m(VAULT_SYNC_JOIN_CHOICE_LABEL)}
                {status.state === "waiting" || status.state === "needs_rejoin" ? (
                  <Badge variant={STATE_BADGES[status.state]} size="sm">
                    {m(presentation.label)}
                  </Badge>
                ) : null}
              </span>
            }
            description={m(VAULT_SYNC_JOIN_CHOICE_DESCRIPTION)}
            status={joinSentences([
              presentation.description ? m(presentation.description) : null,
              vaultSyncPendingLabel(status.pendingUploads, m),
              status.problem ? vaultSyncProblemMessage(status.problem, m) : null,
              m(VAULT_SYNC_NOTICE),
            ])}
            control={
              <Switch
                aria-label={m(VAULT_SYNC_JOIN_CHOICE_LABEL)}
                checked={vaultSyncShared(status.state)}
                disabled={disabled || status.state === "unavailable"}
                onCheckedChange={(checked) =>
                  void (checked
                    ? run("join", gt`Could not share secrets`, () => join(target))
                    : run("leave", gt`Could not stop sharing secrets`, () => leave(target)))
                }
              />
            }
          />
          {status.state === "needs_rejoin" ? (
            <SettingsRow
              title={gt`Rejoin`}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => void run("join", gt`Could not rejoin`, () => join(target))}
                >
                  <T>Rejoin</T>
                </Button>
              }
            />
          ) : null}
          {status.state === "on"
            ? vaultSyncEnvironmentRows(status, labelOf, m).map((row) => (
                <SettingsRow
                  key={row.environmentId}
                  title={row.label}
                  description={row.detail}
                  control={
                    row.canRevoke ? (
                      <Button
                        size="xs"
                        variant="ghost-destructive"
                        disabled={disabled}
                        onClick={async () => {
                          if (!(await confirmSync(vaultSyncConfirmations.revoke(row.label, m))))
                            return;
                          await run("revoke", gt`Could not revoke ${{ machine: row.label }}`, () =>
                            revoke({ environmentId, input: { environmentId: row.environmentId } }),
                          );
                        }}
                      >
                        <T context="button, removes a machine from secret sync">Revoke</T>
                      </Button>
                    ) : null
                  }
                />
              ))
            : null}
          {actions.includes("rotate") ? (
            <SettingsRow
              title={gt`Rotate key`}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={disabled}
                  onClick={async () => {
                    if (!(await confirmSync(translated(vaultSyncConfirmations.rotate)))) return;
                    await run("rotate", gt`Could not rotate the key`, () => rotate(target));
                  }}
                >
                  <T>Rotate key</T>
                </Button>
              }
            />
          ) : null}
          {actions.includes("turnOff") ? (
            <SettingsRow
              title={gt`Turn off sync everywhere`}
              control={
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={disabled}
                  onClick={async () => {
                    if (!(await confirmSync(translated(vaultSyncConfirmations.turnOff)))) return;
                    await run("turnOff", gt`Could not turn off sync`, () => turnOff(target));
                  }}
                >
                  <T context="button, turns off secret sync">Turn off</T>
                </Button>
              }
            />
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
