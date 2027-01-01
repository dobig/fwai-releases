import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { AttachmentCreateUploadUrlResult } from "../assets.ts";
import { EnvironmentAuthorizationError } from "../auth.ts";
import { ThreadId } from "../baseSchemas.ts";
import { SecretRequestError } from "../secretRequest.ts";
import {
  FwaiChatBotBindError,
  FwaiChatBotBindInput,
  FwaiChatBotMachineCeilingState,
  FwaiChatBotSetMachineCeilingInput,
  FwaiChatBotAllowOnceInput,
  FwaiChatBotDeliveryThread,
  FwaiChatBotDeliveryThreadInput,
  FwaiChatBotUnbindInput,
  FwaiChatBotsState,
} from "./chatBotBinding.ts";
import { ChatBot } from "./chatBots.ts";
import { FWAI_CLIENT_ACTIONS_RPCS, FWAI_CLIENT_ACTIONS_WS_METHODS } from "./clientActions.ts";
import { FWAI_CONFIRM_CARD_RPCS, FWAI_CONFIRM_CARD_WS_METHODS } from "./confirmCards.ts";
import { FWAI_DESKTOP_RPCS, FWAI_DESKTOP_WS_METHODS } from "./desktopCalls.ts";
import {
  FwaiAttestationRegistration,
  FwaiAttestationRegistrationInput,
  FwaiAttestationReport,
  FwaiGatewayConnectResult,
  FwaiGatewayConnectionState,
  FwaiGatewayRpcError,
} from "./fwaiGateway.ts";
import {
  FWAI_LOCAL_DEVICE_RPCS,
  FWAI_LOCAL_EXEC_AUDIT_RPCS,
  FWAI_LOCAL_EXEC_CARD_RPCS,
  FWAI_LOCAL_EXEC_CARD_WS_METHODS,
  FWAI_LOCAL_EXEC_CHANNEL_RPCS,
  FWAI_LOCAL_EXEC_CHANNEL_WS_METHODS,
  FWAI_LOCAL_EXEC_WS_METHODS,
} from "./localExecRpc.ts";
import {
  FWAI_CLIENT_PREFERENCES_RPCS,
  FWAI_CLIENT_PREFERENCES_WS_METHODS,
} from "./clientPreferences.ts";
import { FWAI_LOCAL_SYNC_RPCS, FWAI_LOCAL_SYNC_WS_METHODS } from "./localSyncRpc.ts";
import { FWAI_NOTIFICATION_RPCS, FWAI_NOTIFICATION_WS_METHODS } from "./notificationCenter.ts";
import { FWAI_JOBS_RPCS, FWAI_JOBS_WS_METHODS } from "./jobsRpc.ts";
import { FWAI_PLUGIN_RPCS, FWAI_PLUGIN_WS_METHODS } from "./plugins.ts";
import { FWAI_SYNC_MANAGE_CHANNEL_RPCS, FWAI_SYNC_MANAGE_WS_METHODS } from "./syncManageChannel.ts";
import {
  LinkChain,
  LinkCreateInput,
  LinkCreateResult,
  LinkError,
  LinkGetChainInput,
  LinkGroupInput,
  LinkGroupsSnapshot,
  LinkRemoveMemberInput,
  LinkSetMemberInput,
  LinkStopTaskInput,
} from "./linkGroups.ts";
import {
  PersonalAgentAskInput,
  PersonalAgentAskResult,
  PersonalAgentConfigureInput,
  PersonalAgentEnableAutomaticallyInput,
  PersonalAgentError,
  PersonalAgentPermissions,
  PersonalAgentSetEnabledInput,
  PersonalAgentState,
} from "./personalAgent.ts";
import { SecretVaultApprovalInput } from "./secretRequest.ts";
import {
  FwaiSyncBindingSummary,
  FwaiSyncFlushReport,
  FwaiSyncFlushRequest,
  FwaiSyncListBindingsInput,
  FwaiSyncRpcError,
  FwaiSyncServeInput,
  FwaiSyncSettleInput,
  FwaiSyncSettleResult,
} from "./sync.ts";
import {
  ThreadCopyError,
  ThreadCopyExportInput,
  ThreadCopyExportResult,
  ThreadCopyImportInput,
  ThreadCopyImportResult,
  ThreadCopyPrepareUploadInput,
} from "./threadCopy.ts";
import {
  FwaiSyncSnapshot,
  FwaiSyncSnapshotCreateInput,
  FwaiSyncSnapshotError,
  FwaiSyncSnapshotFileVersion,
  FwaiSyncSnapshotFileVersionsInput,
  FwaiSyncSnapshotListInput,
  FwaiSyncSnapshotRestoreInput,
  FwaiSyncSnapshotRestoreResult,
} from "./syncSnapshots.ts";
import {
  ThreadShareDecideInput,
  ThreadShareError,
  ThreadShareGrantInput,
  ThreadShareLinkCreateInput,
  ThreadShareLinkCreateResult,
  ThreadShareResult,
  ThreadShareRevokeInput,
} from "./threadShare.ts";
import {
  VaultCreateInput,
  VaultDeleteInput,
  VaultEntrySummary,
  VaultError,
  VaultListResult,
  VaultMatchesForRequestInput,
  VaultMatchesForRequestResult,
  VaultPreviousVersionInput,
  VaultSyncError,
  VaultSyncRevokeInput,
  VaultSyncStatus,
  VaultUpdateInput,
} from "./vault.ts";

/** fwai's WebSocket methods; spread into upstream's `WS_METHODS`. */
export const FWAI_WS_METHODS = {
  fwaiGatewaySubscribe: "fwai.gateway.subscribe",
  fwaiGatewayConnect: "fwai.gateway.connect",
  fwaiGatewayDisconnect: "fwai.gateway.disconnect",
  fwaiAttestationRegistration: "fwai.attestation.registration",
  fwaiAttestationReport: "fwai.attestation.report",
  secretsAnswerVaultApproval: "secrets.answerVaultApproval",
  vaultList: "vault.list",
  vaultCreate: "vault.create",
  vaultUpdate: "vault.update",
  vaultDelete: "vault.delete",
  vaultMatchesForRequest: "vault.matchesForRequest",
  vaultUsePreviousVersion: "vault.usePreviousVersion",
  vaultSyncStatus: "vault.syncStatus",
  vaultSyncJoin: "vault.syncJoin",
  vaultSyncLeave: "vault.syncLeave",
  vaultSyncTurnOff: "vault.syncTurnOff",
  vaultSyncRotate: "vault.syncRotate",
  vaultSyncRevoke: "vault.syncRevoke",
  threadShareGrant: "threadShare.grant",
  threadShareRevoke: "threadShare.revoke",
  threadShareList: "threadShare.list",
  threadShareDecide: "threadShare.decide",
  threadShareCreateLink: "threadShare.createLink",
  threadCopyExport: "fwai.threadCopy.export",
  threadCopyImport: "fwai.threadCopy.import",
  threadCopyPrepareUpload: "fwai.threadCopy.prepareUpload",
  linksSubscribe: "links.subscribe",
  linksCreate: "links.create",
  linksSetMember: "links.setMember",
  linksRemoveMember: "links.removeMember",
  linksPause: "links.pause",
  linksResume: "links.resume",
  linksEnd: "links.end",
  linksStopTask: "links.stopTask",
  linksGetChain: "links.getChain",
  personalAgentGetState: "personalAgent.getState",
  personalAgentSetEnabled: "personalAgent.setEnabled",
  personalAgentEnableAutomatically: "personalAgent.enableAutomatically",
  personalAgentSetPermissions: "personalAgent.setPermissions",
  personalAgentConfigure: "personalAgent.configure",
  personalAgentAsk: "personalAgent.ask",
  chatBotsState: "chatBots.state",
  chatBotsBind: "chatBots.bind",
  chatBotsUnbind: "chatBots.unbind",
  chatBotsSubscribe: "chatBots.subscribe",
  chatBotsDeliveryThread: "chatBots.deliveryThread",
  chatBotsMachineCeiling: "chatBots.machineCeiling",
  chatBotsSetMachineCeiling: "chatBots.setMachineCeiling",
  chatBotsAllowOnce: "chatBots.allowOnce",
  fwaiSyncServe: "fwai.sync.serve",
  fwaiSyncReportFlush: "fwai.sync.reportFlush",
  fwaiSyncListBindings: "fwai.sync.listBindings",
  fwaiSyncSettle: "fwai.sync.settle",
  syncSnapshotsList: "fwai.syncSnapshots.list",
  syncSnapshotsCreate: "fwai.syncSnapshots.create",
  syncSnapshotsFileVersions: "fwai.syncSnapshots.fileVersions",
  syncSnapshotsRestore: "fwai.syncSnapshots.restore",
  // A computer's channel for the cloud environment's agents to drive its sync.
  ...FWAI_SYNC_MANAGE_WS_METHODS,
  // The local server's own device and cloud link, for its desktop UI.
  localDeviceGetState: FWAI_LOCAL_EXEC_WS_METHODS.localDeviceGetState,
  localDeviceSubscribe: FWAI_LOCAL_EXEC_WS_METHODS.localDeviceSubscribe,
  localDeviceSetEnabled: FWAI_LOCAL_EXEC_WS_METHODS.localDeviceSetEnabled,
  localDeviceAuditList: FWAI_LOCAL_EXEC_WS_METHODS.localDeviceAuditList,
  ...FWAI_LOCAL_EXEC_CARD_WS_METHODS,
  // Cloud sync run by the local server, for its desktop UI.
  ...FWAI_LOCAL_SYNC_WS_METHODS,
  // The channel a local server serves its computer on, and the computers the cloud knows.
  ...FWAI_LOCAL_EXEC_CHANNEL_WS_METHODS,
  // The notification center, kept in the cloud environment for every computer.
  ...FWAI_NOTIFICATION_WS_METHODS,
  // A desktop app on this computer serving this server: calls into its main process.
  ...FWAI_DESKTOP_WS_METHODS,
  ...FWAI_CLIENT_PREFERENCES_WS_METHODS,
  // The client whose message started a run, doing what only a client can for its tools.
  ...FWAI_CLIENT_ACTIONS_WS_METHODS,
  // Confirm cards: tool calls held for the owner's approval.
  ...FWAI_CONFIRM_CARD_WS_METHODS,
  // fwai Bot's jobs, for its owner's clients.
  ...FWAI_JOBS_WS_METHODS,
  // Plugins: installed HTML apps, their bridge, KV store and text generation.
  ...FWAI_PLUGIN_WS_METHODS,
} as const;

const WsFwaiGatewaySubscribeRpc = Rpc.make(FWAI_WS_METHODS.fwaiGatewaySubscribe, {
  payload: Schema.Struct({}),
  success: FwaiGatewayConnectionState,
  error: FwaiGatewayRpcError,
  stream: true,
});
const WsFwaiGatewayConnectRpc = Rpc.make(FWAI_WS_METHODS.fwaiGatewayConnect, {
  payload: Schema.Struct({}),
  success: FwaiGatewayConnectResult,
  error: FwaiGatewayRpcError,
});
const WsFwaiGatewayDisconnectRpc = Rpc.make(FWAI_WS_METHODS.fwaiGatewayDisconnect, {
  payload: Schema.Struct({}),
  error: FwaiGatewayRpcError,
});
/** The key a signed-in client should register now; null when none is needed or possible. */
const WsFwaiAttestationRegistrationRpc = Rpc.make(FWAI_WS_METHODS.fwaiAttestationRegistration, {
  payload: FwaiAttestationRegistrationInput,
  success: Schema.NullOr(FwaiAttestationRegistration),
  error: FwaiGatewayRpcError,
});
const WsFwaiAttestationReportRpc = Rpc.make(FWAI_WS_METHODS.fwaiAttestationReport, {
  payload: FwaiAttestationReport,
  error: FwaiGatewayRpcError,
});

const WsThreadShareGrantRpc = Rpc.make(FWAI_WS_METHODS.threadShareGrant, {
  payload: ThreadShareGrantInput,
  success: ThreadShareResult,
  error: Schema.Union([ThreadShareError, EnvironmentAuthorizationError]),
});

const WsThreadShareRevokeRpc = Rpc.make(FWAI_WS_METHODS.threadShareRevoke, {
  payload: ThreadShareRevokeInput,
  success: ThreadShareResult,
  error: Schema.Union([ThreadShareError, EnvironmentAuthorizationError]),
});

const WsThreadShareDecideRpc = Rpc.make(FWAI_WS_METHODS.threadShareDecide, {
  payload: ThreadShareDecideInput,
  success: ThreadShareResult,
  error: Schema.Union([ThreadShareError, EnvironmentAuthorizationError]),
});

const WsThreadShareCreateLinkRpc = Rpc.make(FWAI_WS_METHODS.threadShareCreateLink, {
  payload: ThreadShareLinkCreateInput,
  success: ThreadShareLinkCreateResult,
  error: Schema.Union([ThreadShareError, EnvironmentAuthorizationError]),
});

const WsThreadShareListRpc = Rpc.make(FWAI_WS_METHODS.threadShareList, {
  payload: Schema.Struct({ threadId: ThreadId }),
  success: ThreadShareResult,
  error: Schema.Union([ThreadShareError, EnvironmentAuthorizationError]),
});

const threadCopyError = Schema.Union([ThreadCopyError, EnvironmentAuthorizationError]);
const WsThreadCopyExportRpc = Rpc.make(FWAI_WS_METHODS.threadCopyExport, {
  payload: ThreadCopyExportInput,
  success: ThreadCopyExportResult,
  error: threadCopyError,
});
const WsThreadCopyImportRpc = Rpc.make(FWAI_WS_METHODS.threadCopyImport, {
  payload: ThreadCopyImportInput,
  success: ThreadCopyImportResult,
  error: threadCopyError,
});
const WsThreadCopyPrepareUploadRpc = Rpc.make(FWAI_WS_METHODS.threadCopyPrepareUpload, {
  payload: ThreadCopyPrepareUploadInput,
  success: AttachmentCreateUploadUrlResult,
  error: threadCopyError,
});

const linkError = Schema.Union([LinkError, EnvironmentAuthorizationError]);
const WsLinksSubscribeRpc = Rpc.make(FWAI_WS_METHODS.linksSubscribe, {
  payload: Schema.Struct({}),
  success: LinkGroupsSnapshot,
  error: linkError,
  stream: true,
});
const WsLinksCreateRpc = Rpc.make(FWAI_WS_METHODS.linksCreate, {
  payload: LinkCreateInput,
  success: LinkCreateResult,
  error: linkError,
});
const WsLinksSetMemberRpc = Rpc.make(FWAI_WS_METHODS.linksSetMember, {
  payload: LinkSetMemberInput,
  error: linkError,
});
const WsLinksRemoveMemberRpc = Rpc.make(FWAI_WS_METHODS.linksRemoveMember, {
  payload: LinkRemoveMemberInput,
  error: linkError,
});
const WsLinksPauseRpc = Rpc.make(FWAI_WS_METHODS.linksPause, {
  payload: LinkGroupInput,
  error: linkError,
});
const WsLinksResumeRpc = Rpc.make(FWAI_WS_METHODS.linksResume, {
  payload: LinkGroupInput,
  error: linkError,
});
const WsLinksEndRpc = Rpc.make(FWAI_WS_METHODS.linksEnd, {
  payload: LinkGroupInput,
  error: linkError,
});
const WsLinksStopTaskRpc = Rpc.make(FWAI_WS_METHODS.linksStopTask, {
  payload: LinkStopTaskInput,
  error: linkError,
});
const WsLinksGetChainRpc = Rpc.make(FWAI_WS_METHODS.linksGetChain, {
  payload: LinkGetChainInput,
  success: LinkChain,
  error: linkError,
});

const personalAgentError = Schema.Union([PersonalAgentError, EnvironmentAuthorizationError]);
const WsPersonalAgentGetStateRpc = Rpc.make(FWAI_WS_METHODS.personalAgentGetState, {
  payload: Schema.Struct({}),
  success: PersonalAgentState,
  error: personalAgentError,
});
const WsPersonalAgentSetEnabledRpc = Rpc.make(FWAI_WS_METHODS.personalAgentSetEnabled, {
  payload: PersonalAgentSetEnabledInput,
  success: PersonalAgentState,
  error: personalAgentError,
});
const WsPersonalAgentEnableAutomaticallyRpc = Rpc.make(
  FWAI_WS_METHODS.personalAgentEnableAutomatically,
  {
    payload: PersonalAgentEnableAutomaticallyInput,
    success: PersonalAgentState,
    error: personalAgentError,
  },
);
const WsPersonalAgentSetPermissionsRpc = Rpc.make(FWAI_WS_METHODS.personalAgentSetPermissions, {
  payload: PersonalAgentPermissions,
  success: PersonalAgentState,
  error: personalAgentError,
});
const WsPersonalAgentConfigureRpc = Rpc.make(FWAI_WS_METHODS.personalAgentConfigure, {
  payload: PersonalAgentConfigureInput,
  success: PersonalAgentState,
  error: personalAgentError,
});
const WsPersonalAgentAskRpc = Rpc.make(FWAI_WS_METHODS.personalAgentAsk, {
  payload: PersonalAgentAskInput,
  success: PersonalAgentAskResult,
  error: personalAgentError,
});

const WsSecretsAnswerVaultApprovalRpc = Rpc.make(FWAI_WS_METHODS.secretsAnswerVaultApproval, {
  payload: SecretVaultApprovalInput,
  error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
});

const vaultError = Schema.Union([VaultError, EnvironmentAuthorizationError]);
const WsVaultListRpc = Rpc.make(FWAI_WS_METHODS.vaultList, {
  success: VaultListResult,
  error: vaultError,
});
const WsVaultCreateRpc = Rpc.make(FWAI_WS_METHODS.vaultCreate, {
  payload: VaultCreateInput,
  success: VaultEntrySummary,
  error: vaultError,
});
const WsVaultUpdateRpc = Rpc.make(FWAI_WS_METHODS.vaultUpdate, {
  payload: VaultUpdateInput,
  success: VaultEntrySummary,
  error: vaultError,
});
const WsVaultDeleteRpc = Rpc.make(FWAI_WS_METHODS.vaultDelete, {
  payload: VaultDeleteInput,
  error: vaultError,
});
const WsVaultMatchesForRequestRpc = Rpc.make(FWAI_WS_METHODS.vaultMatchesForRequest, {
  payload: VaultMatchesForRequestInput,
  success: VaultMatchesForRequestResult,
  error: vaultError,
});

const WsVaultUsePreviousVersionRpc = Rpc.make(FWAI_WS_METHODS.vaultUsePreviousVersion, {
  payload: VaultPreviousVersionInput,
  success: VaultEntrySummary,
  error: vaultError,
});
const vaultSyncError = Schema.Union([VaultSyncError, EnvironmentAuthorizationError]);
const WsVaultSyncStatusRpc = Rpc.make(FWAI_WS_METHODS.vaultSyncStatus, {
  success: VaultSyncStatus,
  error: vaultSyncError,
});
const WsVaultSyncJoinRpc = Rpc.make(FWAI_WS_METHODS.vaultSyncJoin, {
  success: VaultSyncStatus,
  error: vaultSyncError,
});
const WsVaultSyncLeaveRpc = Rpc.make(FWAI_WS_METHODS.vaultSyncLeave, {
  success: VaultSyncStatus,
  error: vaultSyncError,
});
const WsVaultSyncTurnOffRpc = Rpc.make(FWAI_WS_METHODS.vaultSyncTurnOff, {
  success: VaultSyncStatus,
  error: vaultSyncError,
});
const WsVaultSyncRotateRpc = Rpc.make(FWAI_WS_METHODS.vaultSyncRotate, {
  success: VaultSyncStatus,
  error: vaultSyncError,
});
const WsVaultSyncRevokeRpc = Rpc.make(FWAI_WS_METHODS.vaultSyncRevoke, {
  payload: VaultSyncRevokeInput,
  success: VaultSyncStatus,
  error: vaultSyncError,
});

/** fwai's RPCs; spread into upstream's `WsRpcGroup` so they share its middleware. */
const chatBotsError = Schema.Union([FwaiChatBotBindError, EnvironmentAuthorizationError]);
const WsChatBotsStateRpc = Rpc.make(FWAI_WS_METHODS.chatBotsState, {
  payload: Schema.Struct({}),
  success: FwaiChatBotsState,
  error: chatBotsError,
});
const WsChatBotsBindRpc = Rpc.make(FWAI_WS_METHODS.chatBotsBind, {
  payload: FwaiChatBotBindInput,
  success: ChatBot,
  error: chatBotsError,
});
const WsChatBotsUnbindRpc = Rpc.make(FWAI_WS_METHODS.chatBotsUnbind, {
  payload: FwaiChatBotUnbindInput,
  success: FwaiChatBotsState,
  error: chatBotsError,
});

/** For the AI's owner: the thread a group request ran in, to open from the group. */
const WsChatBotsDeliveryThreadRpc = Rpc.make(FWAI_WS_METHODS.chatBotsDeliveryThread, {
  payload: FwaiChatBotDeliveryThreadInput,
  success: FwaiChatBotDeliveryThread,
  error: chatBotsError,
});

/** For the environment's owner: the machine ceiling of every group AI here. */
const WsChatBotsMachineCeilingRpc = Rpc.make(FWAI_WS_METHODS.chatBotsMachineCeiling, {
  payload: Schema.Struct({}),
  success: FwaiChatBotMachineCeilingState,
  error: chatBotsError,
});
const WsChatBotsSetMachineCeilingRpc = Rpc.make(FWAI_WS_METHODS.chatBotsSetMachineCeiling, {
  payload: FwaiChatBotSetMachineCeilingInput,
  success: FwaiChatBotMachineCeilingState,
  error: chatBotsError,
});

/** For the environment's owner: "only this once" past the ceiling, for one card's continuations. */
const WsChatBotsAllowOnceRpc = Rpc.make(FWAI_WS_METHODS.chatBotsAllowOnce, {
  payload: FwaiChatBotAllowOnceInput,
  success: Schema.Struct({}),
  error: chatBotsError,
});

/** A revision that moves whenever this environment's bound or retired group AIs change. */
const WsChatBotsSubscribeRpc = Rpc.make(FWAI_WS_METHODS.chatBotsSubscribe, {
  payload: Schema.Struct({}),
  success: Schema.Number,
  error: chatBotsError,
  stream: true,
});

const syncError = Schema.Union([FwaiSyncRpcError, EnvironmentAuthorizationError]);
/** A desktop's cloud sync channel: registers its bindings, then receives flush requests. */
const WsFwaiSyncServeRpc = Rpc.make(FWAI_WS_METHODS.fwaiSyncServe, {
  payload: FwaiSyncServeInput,
  success: FwaiSyncFlushRequest,
  error: syncError,
  stream: true,
});
const WsFwaiSyncReportFlushRpc = Rpc.make(FWAI_WS_METHODS.fwaiSyncReportFlush, {
  payload: FwaiSyncFlushReport,
  error: syncError,
});
/**
 * Reads and replaces the cloud's side of conflicting files for the local server holding the
 * binding, so a conflict settles without a missing-file window. Owner only.
 */
const WsFwaiSyncSettleRpc = Rpc.make(FWAI_WS_METHODS.fwaiSyncSettle, {
  payload: FwaiSyncSettleInput,
  success: FwaiSyncSettleResult,
  error: syncError,
});
/** The bindings desktops registered here, for clients that cannot see the desktop's own state. */
const WsFwaiSyncListBindingsRpc = Rpc.make(FWAI_WS_METHODS.fwaiSyncListBindings, {
  payload: FwaiSyncListBindingsInput,
  success: Schema.Array(FwaiSyncBindingSummary),
  error: syncError,
});

// Cloud history: owner-only, like the file system they read and write.
const syncSnapshotsError = Schema.Union([FwaiSyncSnapshotError, EnvironmentAuthorizationError]);
const WsSyncSnapshotsListRpc = Rpc.make(FWAI_WS_METHODS.syncSnapshotsList, {
  payload: FwaiSyncSnapshotListInput,
  success: Schema.Array(FwaiSyncSnapshot),
  error: syncSnapshotsError,
});
const WsSyncSnapshotsCreateRpc = Rpc.make(FWAI_WS_METHODS.syncSnapshotsCreate, {
  payload: FwaiSyncSnapshotCreateInput,
  success: FwaiSyncSnapshot,
  error: syncSnapshotsError,
});
const WsSyncSnapshotsFileVersionsRpc = Rpc.make(FWAI_WS_METHODS.syncSnapshotsFileVersions, {
  payload: FwaiSyncSnapshotFileVersionsInput,
  success: Schema.Array(FwaiSyncSnapshotFileVersion),
  error: syncSnapshotsError,
});
const WsSyncSnapshotsRestoreRpc = Rpc.make(FWAI_WS_METHODS.syncSnapshotsRestore, {
  payload: FwaiSyncSnapshotRestoreInput,
  success: FwaiSyncSnapshotRestoreResult,
  error: syncSnapshotsError,
});

/** The sync methods a local fwai server calls on its cloud environment over its link. */
export const FWAI_SYNC_CHANNEL_RPCS = [
  WsFwaiSyncServeRpc,
  WsFwaiSyncReportFlushRpc,
  WsFwaiSyncSettleRpc,
] as const;

export const FWAI_WS_RPCS = [
  ...FWAI_LOCAL_DEVICE_RPCS,
  ...FWAI_LOCAL_SYNC_RPCS,
  WsThreadShareGrantRpc,
  WsThreadShareRevokeRpc,
  WsThreadShareListRpc,
  WsThreadShareCreateLinkRpc,
  WsThreadShareDecideRpc,
  WsThreadCopyExportRpc,
  WsThreadCopyImportRpc,
  WsThreadCopyPrepareUploadRpc,
  WsLinksSubscribeRpc,
  WsLinksCreateRpc,
  WsLinksSetMemberRpc,
  WsLinksRemoveMemberRpc,
  WsLinksPauseRpc,
  WsLinksResumeRpc,
  WsLinksEndRpc,
  WsLinksStopTaskRpc,
  WsLinksGetChainRpc,
  WsPersonalAgentGetStateRpc,
  WsPersonalAgentSetEnabledRpc,
  WsPersonalAgentEnableAutomaticallyRpc,
  WsPersonalAgentSetPermissionsRpc,
  WsPersonalAgentConfigureRpc,
  WsPersonalAgentAskRpc,
  WsChatBotsStateRpc,
  WsChatBotsBindRpc,
  WsChatBotsUnbindRpc,
  WsChatBotsSubscribeRpc,
  WsChatBotsDeliveryThreadRpc,
  WsChatBotsMachineCeilingRpc,
  WsChatBotsSetMachineCeilingRpc,
  WsChatBotsAllowOnceRpc,
  WsFwaiGatewaySubscribeRpc,
  WsFwaiGatewayConnectRpc,
  WsFwaiGatewayDisconnectRpc,
  WsFwaiAttestationRegistrationRpc,
  WsFwaiAttestationReportRpc,
  WsSecretsAnswerVaultApprovalRpc,
  WsVaultListRpc,
  WsVaultCreateRpc,
  WsVaultUpdateRpc,
  WsVaultDeleteRpc,
  WsVaultMatchesForRequestRpc,
  WsVaultUsePreviousVersionRpc,
  WsVaultSyncStatusRpc,
  WsVaultSyncJoinRpc,
  WsVaultSyncLeaveRpc,
  WsVaultSyncTurnOffRpc,
  WsVaultSyncRotateRpc,
  WsVaultSyncRevokeRpc,
  WsFwaiSyncServeRpc,
  WsFwaiSyncReportFlushRpc,
  WsFwaiSyncListBindingsRpc,
  WsFwaiSyncSettleRpc,
  WsSyncSnapshotsListRpc,
  WsSyncSnapshotsCreateRpc,
  WsSyncSnapshotsFileVersionsRpc,
  WsSyncSnapshotsRestoreRpc,
  ...FWAI_SYNC_MANAGE_CHANNEL_RPCS,
  ...FWAI_LOCAL_EXEC_CARD_RPCS,
  ...FWAI_LOCAL_EXEC_CHANNEL_RPCS,
  ...FWAI_LOCAL_EXEC_AUDIT_RPCS,
  ...FWAI_NOTIFICATION_RPCS,
  ...FWAI_DESKTOP_RPCS,
  ...FWAI_CLIENT_PREFERENCES_RPCS,
  ...FWAI_CLIENT_ACTIONS_RPCS,
  ...FWAI_CONFIRM_CARD_RPCS,
  ...FWAI_JOBS_RPCS,
  ...FWAI_PLUGIN_RPCS,
] as const;
