import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "../auth.ts";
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
  [M.personalAgentSetPermissions]: AuthAccessWriteScope,
  [M.personalAgentConfigure]: AuthAccessWriteScope,
  [M.personalAgentAsk]: AuthOrchestrationOperateScope,
  // Copying a thread reads its conversation and checkout, and creates a thread and worktree.
  [M.threadCopyExport]: AuthOrchestrationOperateScope,
  [M.threadCopyImport]: AuthOrchestrationOperateScope,
  // Binding a thread to a group lets its members run work here, like a grant.
  [M.chatBotsBind]: AuthAccessWriteScope,
  [M.chatBotsUnbind]: AuthOrchestrationOperateScope,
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
} as const;
