import { useAtomValue } from "@effect/atom-react";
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
import type { EnvironmentId, VaultSyncStatus } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const failureMessage = (failure: unknown, fallback: string) =>
  failure instanceof Error && failure.message ? failure.message : fallback;

function confirmSync(confirmation: VaultSyncConfirmation, onConfirm: () => void) {
  Dialog.confirm({
    title: confirmation.title,
    message: confirmation.message,
    confirmText: confirmation.confirmText,
    destructive: confirmation.destructive,
    onConfirm,
  });
}

/** Sync of one environment's vault through fwai Connect. The environment does all the crypto. */
export function SettingsSecretsSyncSection({
  environmentId,
  onEntriesChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly onEntriesChanged: () => void;
}) {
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the sync status from the chosen environment when it is shown
  useEffect(() => {
    void readStatus({ environmentId, input: undefined }).then((result) => {
      if (result._tag === "Success") setStatus(result.value);
      else if (!isAtomCommandInterrupted(result)) {
        setError(failureMessage(squashAtomCommandFailure(result), "Could not read sync status."));
      }
    });
  }, [readStatus, environmentId]);

  const run = (
    action: VaultSyncAction,
    call: () => Promise<AtomCommandResult<VaultSyncStatus, unknown>>,
  ) => {
    setBusy(action);
    setError(null);
    void call().then((result) => {
      setBusy(null);
      if (result._tag === "Success") {
        setStatus(result.value);
        onEntriesChanged();
      } else if (!isAtomCommandInterrupted(result)) {
        setError(failureMessage(squashAtomCommandFailure(result), "Try again."));
      }
    });
  };
  const target = { environmentId, input: undefined };

  if (status === null) {
    return error === null ? null : (
      <SettingsSection title="Sync">
        <ListRowLayout label="Could not read sync status" description={error} />
      </SettingsSection>
    );
  }
  const presentation = VAULT_SYNC_STATE_PRESENTATION[status.state];
  const actions = vaultSyncActions(status.state);
  const disabled = !canManage || busy !== null;
  const statusDetail = [
    presentation.description,
    vaultSyncPendingLabel(status.pendingUploads),
    status.problem ? vaultSyncProblemMessage(status.problem) : null,
  ]
    .filter(Boolean)
    .join(" ");
  const labelOf = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.label;

  return (
    <SettingsSection title="Sync" footer={VAULT_SYNC_NOTICE}>
      <SettingsSwitchRow
        label={VAULT_SYNC_JOIN_CHOICE_LABEL}
        subtitle={VAULT_SYNC_JOIN_CHOICE_DESCRIPTION}
        value={vaultSyncShared(status.state)}
        disabled={disabled || status.state === "unavailable"}
        onValueChange={(on) =>
          run(on ? "join" : "leave", () => (on ? join(target) : leave(target)))
        }
      />
      {statusDetail === "" &&
      status.state !== "waiting" &&
      status.state !== "needs_rejoin" ? null : (
        <ListRowLayout
          label="Status"
          detail={presentation.label}
          description={statusDetail === "" ? undefined : statusDetail}
        />
      )}
      {status.state === "on"
        ? vaultSyncEnvironmentRows(status, labelOf).map((row) =>
            row.canRevoke ? (
              <Pressable
                key={row.environmentId}
                accessibilityRole="button"
                accessibilityLabel={`Revoke ${row.label}`}
                disabled={disabled}
                onPress={() =>
                  confirmSync(vaultSyncConfirmations.revoke(row.label), () =>
                    run("revoke", () =>
                      revoke({ environmentId, input: { environmentId: row.environmentId } }),
                    ),
                  )
                }
                className="active:opacity-70"
              >
                <ListRowLayout
                  icon="desktopcomputer"
                  label={row.label}
                  {...(row.detail === undefined ? {} : { description: row.detail })}
                  disabled={disabled}
                  accessory={<Text className="text-danger-foreground">Revoke</Text>}
                />
              </Pressable>
            ) : (
              <ListRowLayout
                key={row.environmentId}
                icon="desktopcomputer"
                label={row.label}
                {...(row.detail === undefined ? {} : { description: row.detail })}
              />
            ),
          )
        : null}
      {status.state === "needs_rejoin" ? (
        <SettingsActionRow
          icon="arrow.clockwise"
          label="Rejoin"
          loading={busy === "join"}
          disabled={disabled}
          onPress={() => run("join", () => join(target))}
        />
      ) : null}
      {actions.includes("rotate") ? (
        <SettingsActionRow
          icon="arrow.clockwise"
          label="Rotate key"
          loading={busy === "rotate"}
          disabled={disabled}
          onPress={() =>
            confirmSync(vaultSyncConfirmations.rotate, () => run("rotate", () => rotate(target)))
          }
        />
      ) : null}
      {actions.includes("turnOff") ? (
        <SettingsActionRow
          icon="trash"
          tone="danger"
          label="Turn off sync everywhere"
          loading={busy === "turnOff"}
          disabled={disabled}
          onPress={() =>
            confirmSync(vaultSyncConfirmations.turnOff, () => run("turnOff", () => turnOff(target)))
          }
        />
      ) : null}
      {error === null ? null : (
        <ListRowLayout label="Could not update sync" description={error} tone="danger" />
      )}
    </SettingsSection>
  );
}
