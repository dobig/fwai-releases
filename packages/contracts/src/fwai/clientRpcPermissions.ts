import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
} from "../auth.ts";
import { FWAI_CONFIRM_CARD_RPC_SCOPES } from "./confirmCards.ts";
import { FWAI_JOBS_RPC_SCOPES } from "./jobsRpc.ts";
import { FWAI_LOCAL_EXEC_RPC_SCOPES } from "./localExecRpc.ts";
import { FWAI_LOCAL_SYNC_RPC_SCOPES } from "./localSyncRpc.ts";
import { FWAI_NOTIFICATION_RPC_SCOPES } from "./notificationCenter.ts";
import { FWAI_PLUGIN_RPC_SCOPES } from "./plugins.ts";
import { FWAI_WS_METHODS as M } from "./rpc.ts";

/** Spread into upstream's `CLIENT_GUARDED_RPC_SCOPES`. */
export const FWAI_CLIENT_GUARDED_RPC_SCOPES = {
  [M.linksCreate]: AuthOrchestrationOperateScope,
  [M.linksSetMember]: AuthOrchestrationOperateScope,
  [M.linksRemoveMember]: AuthOrchestrationOperateScope,
  [M.linksPause]: AuthOrchestrationOperateScope,
  [M.linksResume]: AuthOrchestrationOperateScope,
  [M.linksEnd]: AuthOrchestrationOperateScope,
  [M.linksStopTask]: AuthOrchestrationOperateScope,
  // Sharing hands thread access to other accounts, like a pairing link.
  [M.threadShareGrant]: AuthAccessWriteScope,
  [M.threadShareRevoke]: AuthAccessWriteScope,
  [M.threadShareDecide]: AuthAccessWriteScope,
  [M.threadShareCreateLink]: AuthAccessWriteScope,
  // The personal agent's environment and permissions are grants (#22, #23).
  [M.personalAgentSetEnabled]: AuthAccessWriteScope,
  [M.personalAgentEnableAutomatically]: AuthAccessWriteScope,
  [M.personalAgentSetPermissions]: AuthAccessWriteScope,
  [M.personalAgentConfigure]: AuthAccessWriteScope,
  [M.personalAgentAsk]: AuthOrchestrationOperateScope,
  // Copying a thread reads its conversation and creates a thread; code adds scopes, see below.
  [M.threadCopyExport]: AuthOrchestrationOperateScope,
  [M.threadCopyImport]: AuthOrchestrationOperateScope,
  [M.threadCopyPrepareUpload]: AuthSourceControlWriteScope,
  // Binding a thread to a group lets its members run work here, like a grant.
  [M.chatBotsBind]: AuthAccessWriteScope,
  [M.chatBotsUnbind]: AuthOrchestrationOperateScope,
  // What the environment lets a bot do is a grant, like binding it.
  [M.chatBotsMachineCeiling]: AuthAccessWriteScope,
  [M.chatBotsSetMachineCeiling]: AuthAccessWriteScope,
  [M.chatBotsAllowOnce]: AuthAccessWriteScope,
  // The vault. Reads list names and domains, never values.
  [M.vaultList]: AuthOrchestrationReadScope,
  [M.vaultMatchesForRequest]: AuthOrchestrationReadScope,
  [M.vaultCreate]: AuthSettingsWriteScope,
  [M.vaultUpdate]: AuthSettingsWriteScope,
  [M.vaultDelete]: AuthSettingsWriteScope,
  [M.vaultUsePreviousVersion]: AuthSettingsWriteScope,
  [M.vaultSyncStatus]: AuthOrchestrationReadScope,
  [M.vaultSyncJoin]: AuthSettingsWriteScope,
  [M.vaultSyncLeave]: AuthSettingsWriteScope,
  [M.vaultSyncTurnOff]: AuthSettingsWriteScope,
  [M.vaultSyncRotate]: AuthSettingsWriteScope,
  [M.vaultSyncRevoke]: AuthSettingsWriteScope,
  [M.secretsAnswerVaultApproval]: AuthOrchestrationOperateScope,
  // Registers the environment's attestation key under the client's own fwai account.
  [M.fwaiAttestationRegistration]: AuthProvidersManageScope,
  [M.fwaiAttestationReport]: AuthProvidersManageScope,
  // Cloud history copies and restores workspace files.
  [M.syncSnapshotsList]: AuthFilesystemReadScope,
  [M.syncSnapshotsFileVersions]: AuthFilesystemReadScope,
  [M.syncSnapshotsCreate]: AuthFilesystemWriteScope,
  [M.syncSnapshotsRestore]: AuthFilesystemWriteScope,
  // "Allow cloud environments to run commands on this computer".
  [M.localDeviceSetEnabled]: AuthSettingsWriteScope,
  // Approving or stopping a command on the owner's computer (`run_on_local`).
  [M.localExecDecide]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecDecide],
  [M.localExecAbort]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecAbort],
  // Cloud sync run by the local server: this computer's folders.
  ...FWAI_LOCAL_SYNC_RPC_SCOPES,
  // The notification center in the cloud environment: reading, marking, and acting on a computer.
  [M.notificationsSubscribe]: FWAI_NOTIFICATION_RPC_SCOPES[M.notificationsSubscribe],
  [M.notificationsMarkRead]: FWAI_NOTIFICATION_RPC_SCOPES[M.notificationsMarkRead],
  [M.notificationsClear]: FWAI_NOTIFICATION_RPC_SCOPES[M.notificationsClear],
  [M.notificationsAct]: FWAI_NOTIFICATION_RPC_SCOPES[M.notificationsAct],
  // Seeing and answering confirm cards; owner sessions only (ThreadAccessPolicy).
  [M.confirmCardsSubscribe]: FWAI_CONFIRM_CARD_RPC_SCOPES[M.confirmCardsSubscribe],
  [M.confirmCardsAnswer]: FWAI_CONFIRM_CARD_RPC_SCOPES[M.confirmCardsAnswer],
  // Changing fwai Bot's jobs; owner sessions only (ThreadAccessPolicy).
  [M.jobsApply]: FWAI_JOBS_RPC_SCOPES[M.jobsApply],
  // Installing and managing plugins changes what runs in every client; owner sessions only.
  [M.pluginsPrepareZipUpload]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsPrepareZipUpload],
  [M.pluginsInspectSource]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsInspectSource],
  [M.pluginsConfirmInstall]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsConfirmInstall],
  [M.pluginsInspectPendingRevision]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsInspectPendingRevision],
  [M.pluginsApprovePendingRevision]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsApprovePendingRevision],
  [M.pluginsDiscardPendingRevision]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsDiscardPendingRevision],
  [M.pluginsSetEnabled]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsSetEnabled],
  [M.pluginsUninstall]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsUninstall],
  [M.pluginsBridgeWrite]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsBridgeWrite],
  [M.pluginsBridgeModelGenerate]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsBridgeModelGenerate],
} as const;

const field = (input: unknown, key: string): unknown =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>)[key] : undefined;

/** Applying a copy's bundle makes a worktree and a branch and writes its files there. */
const THREAD_COPY_APPLY_SCOPES = [
  AuthOrchestrationOperateScope,
  AuthFilesystemWriteScope,
  AuthSourceControlWriteScope,
] as const;

/**
 * Scopes that depend on the call's input, checked before upstream's table. Clients pass a partial
 * input to `permissionAtom` (`{ withCode: true }`, `{ bundle }`), so only the deciding field is read.
 */
export function fwaiClientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] | undefined {
  switch (method) {
    // A bundle carries the checkout's untracked files too, as reading the file system would.
    case M.threadCopyExport:
      return field(input, "withCode") === true
        ? [AuthOrchestrationOperateScope, AuthFilesystemReadScope]
        : undefined;
    case M.threadCopyImport:
      return field(input, "bundle") === undefined ? undefined : THREAD_COPY_APPLY_SCOPES;
    case M.threadCopyPrepareUpload:
      return THREAD_COPY_APPLY_SCOPES;
    default:
      return undefined;
  }
}
