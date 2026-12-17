import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import {
  FwaiLocalDeviceSetEnabledInput,
  FwaiLocalDeviceState,
  FwaiLocalDeviceStatus,
  FwaiLocalDevicesSnapshot,
  FwaiLocalExecAuditListInput,
  FwaiLocalExecAuditListResult,
  FwaiLocalExecCard,
  FwaiLocalExecCardEvent,
  FwaiLocalExecDecideInput,
  FwaiLocalExecIdInput,
  FwaiLocalExecLogChunk,
  FwaiLocalExecLogReadInput,
  FwaiLocalExecReport,
  FwaiLocalExecRpcError,
  FwaiLocalExecServeInput,
  FwaiLocalExecServerMessage,
  FwaiLocalExecThreadInput,
} from "./localExec.ts";

/**
 * Local execution's WebSocket methods. Each group below joins `FWAI_WS_METHODS` / `FWAI_WS_RPCS`,
 * with its scopes from `FWAI_LOCAL_EXEC_RPC_SCOPES`, together with its handlers, so the server
 * never serves a method it has no handler for. All of them have joined.
 */
export const FWAI_LOCAL_EXEC_WS_METHODS = {
  // The local server's own state, served by the local environment to its desktop UI.
  localDeviceGetState: "fwai.localDevice.getState",
  localDeviceSubscribe: "fwai.localDevice.subscribe",
  localDeviceSetEnabled: "fwai.localDevice.setEnabled",
  localDeviceAuditList: "fwai.localDevice.auditList",
  // The channel a local server opens on its cloud environment.
  localExecServe: "fwai.localExec.serve",
  localExecReport: "fwai.localExec.report",
  localExecUpdateStatus: "fwai.localExec.updateStatus",
  // The cloud environment's computers, online and seen before.
  localExecDevicesList: "fwai.localExec.devices.list",
  localExecDevicesSubscribe: "fwai.localExec.devices.subscribe",
  // Cards and approvals in the cloud environment.
  localExecCardsList: "fwai.localExec.cards.list",
  localExecCardsSubscribe: "fwai.localExec.cards.subscribe",
  localExecPendingApprovals: "fwai.localExec.cards.pendingApprovals",
  localExecReadLog: "fwai.localExec.readLog",
  localExecDecide: "fwai.localExec.decide",
  localExecAbort: "fwai.localExec.abort",
} as const;

const M = FWAI_LOCAL_EXEC_WS_METHODS;

/** The card and approval methods, as they join `FWAI_WS_METHODS`. */
export const FWAI_LOCAL_EXEC_CARD_WS_METHODS = {
  localExecCardsList: M.localExecCardsList,
  localExecCardsSubscribe: M.localExecCardsSubscribe,
  localExecPendingApprovals: M.localExecPendingApprovals,
  localExecReadLog: M.localExecReadLog,
  localExecDecide: M.localExecDecide,
  localExecAbort: M.localExecAbort,
} as const;
/** The channel and device-list methods, as they join `FWAI_WS_METHODS`. */
export const FWAI_LOCAL_EXEC_CHANNEL_WS_METHODS = {
  localExecServe: M.localExecServe,
  localExecReport: M.localExecReport,
  localExecUpdateStatus: M.localExecUpdateStatus,
  localExecDevicesList: M.localExecDevicesList,
  localExecDevicesSubscribe: M.localExecDevicesSubscribe,
} as const;
const error = Schema.Union([FwaiLocalExecRpcError, EnvironmentAuthorizationError]);

const LocalDeviceGetStateRpc = Rpc.make(M.localDeviceGetState, {
  payload: Schema.Struct({}),
  success: FwaiLocalDeviceState,
  error,
});
/** The state now, then on every change. */
const LocalDeviceSubscribeRpc = Rpc.make(M.localDeviceSubscribe, {
  payload: Schema.Struct({}),
  success: FwaiLocalDeviceState,
  error,
  stream: true,
});
const LocalDeviceSetEnabledRpc = Rpc.make(M.localDeviceSetEnabled, {
  payload: FwaiLocalDeviceSetEnabledInput,
  success: FwaiLocalDeviceState,
  error,
});
const LocalDeviceAuditListRpc = Rpc.make(M.localDeviceAuditList, {
  payload: FwaiLocalExecAuditListInput,
  success: FwaiLocalExecAuditListResult,
  error,
});

/** Registers the computer; the stream carries execution requests and cancellations. */
const LocalExecServeRpc = Rpc.make(M.localExecServe, {
  payload: FwaiLocalExecServeInput,
  success: FwaiLocalExecServerMessage,
  error,
  stream: true,
});
const LocalExecReportRpc = Rpc.make(M.localExecReport, {
  payload: FwaiLocalExecReport,
  error,
});
/** Replaces the serving computer's status without dropping the `serve` stream. */
const LocalExecUpdateStatusRpc = Rpc.make(M.localExecUpdateStatus, {
  payload: FwaiLocalDeviceStatus,
  error,
});

const LocalExecDevicesListRpc = Rpc.make(M.localExecDevicesList, {
  payload: Schema.Struct({}),
  success: FwaiLocalDevicesSnapshot,
  error,
});
/** The whole list now, then again on every change. */
const LocalExecDevicesSubscribeRpc = Rpc.make(M.localExecDevicesSubscribe, {
  payload: Schema.Struct({}),
  success: FwaiLocalDevicesSnapshot,
  error,
  stream: true,
});

const LocalExecCardsListRpc = Rpc.make(M.localExecCardsList, {
  payload: FwaiLocalExecThreadInput,
  success: Schema.Array(FwaiLocalExecCard),
  error,
});
const LocalExecCardsSubscribeRpc = Rpc.make(M.localExecCardsSubscribe, {
  payload: FwaiLocalExecThreadInput,
  success: FwaiLocalExecCardEvent,
  error,
  stream: true,
});
/** Cards waiting for approval in any thread. */
const LocalExecPendingApprovalsRpc = Rpc.make(M.localExecPendingApprovals, {
  payload: Schema.Struct({}),
  success: Schema.Array(FwaiLocalExecCard),
  error,
});
const LocalExecReadLogRpc = Rpc.make(M.localExecReadLog, {
  payload: FwaiLocalExecLogReadInput,
  success: FwaiLocalExecLogChunk,
  error,
});
const LocalExecDecideRpc = Rpc.make(M.localExecDecide, {
  payload: FwaiLocalExecDecideInput,
  success: FwaiLocalExecCard,
  error,
});
const LocalExecAbortRpc = Rpc.make(M.localExecAbort, {
  payload: FwaiLocalExecIdInput,
  success: FwaiLocalExecCard,
  error,
});

export const FWAI_LOCAL_DEVICE_RPCS = [
  LocalDeviceGetStateRpc,
  LocalDeviceSubscribeRpc,
  LocalDeviceSetEnabledRpc,
] as const;
export const FWAI_LOCAL_EXEC_AUDIT_RPCS = [LocalDeviceAuditListRpc] as const;
export const FWAI_LOCAL_EXEC_CHANNEL_RPCS = [
  LocalExecServeRpc,
  LocalExecReportRpc,
  LocalExecUpdateStatusRpc,
  LocalExecDevicesListRpc,
  LocalExecDevicesSubscribeRpc,
] as const;
export const FWAI_LOCAL_EXEC_CARD_RPCS = [
  LocalExecCardsListRpc,
  LocalExecCardsSubscribeRpc,
  LocalExecPendingApprovalsRpc,
  LocalExecReadLogRpc,
  LocalExecDecideRpc,
  LocalExecAbortRpc,
] as const;

/**
 * Each method's scope. Collaborators (orchestration read) may list, follow and read a card's log
 * in a thread shared with them, so those three join `ThreadAccessPolicy`'s allowlist with a thread
 * check; deciding and aborting never do.
 */
export const FWAI_LOCAL_EXEC_RPC_SCOPES = {
  [M.localDeviceGetState]: AuthOrchestrationReadScope,
  [M.localDeviceSubscribe]: AuthOrchestrationReadScope,
  [M.localDeviceSetEnabled]: AuthSettingsWriteScope,
  [M.localDeviceAuditList]: AuthFilesystemReadScope,
  // Only a session that may write the environment's files serves a computer, as with sync.
  [M.localExecServe]: AuthFilesystemWriteScope,
  [M.localExecReport]: AuthFilesystemWriteScope,
  [M.localExecUpdateStatus]: AuthFilesystemWriteScope,
  [M.localExecDevicesList]: AuthOrchestrationReadScope,
  [M.localExecDevicesSubscribe]: AuthOrchestrationReadScope,
  [M.localExecCardsList]: AuthOrchestrationReadScope,
  [M.localExecCardsSubscribe]: AuthOrchestrationReadScope,
  [M.localExecPendingApprovals]: AuthOrchestrationReadScope,
  [M.localExecReadLog]: AuthOrchestrationReadScope,
  [M.localExecDecide]: AuthOrchestrationOperateScope,
  [M.localExecAbort]: AuthOrchestrationOperateScope,
} as const satisfies Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>;

/** The methods a collaborator may call, each checked against the card's or input's thread. */
export const FWAI_LOCAL_EXEC_COLLABORATOR_METHODS = [
  M.localExecCardsList,
  M.localExecCardsSubscribe,
  M.localExecReadLog,
] as const;
