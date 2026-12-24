import {
  FWAI_CLIENT_ACTIONS_WS_METHODS as A,
  FWAI_CONFIRM_CARD_WS_METHODS as K,
  FWAI_DESKTOP_WS_METHODS as D,
  FWAI_LOCAL_EXEC_CARD_WS_METHODS as M,
  FWAI_LOCAL_EXEC_CHANNEL_WS_METHODS as C,
  FWAI_LOCAL_EXEC_WS_METHODS,
} from "@t3tools/contracts";

/**
 * The metrics group of each `run_on_local` method, and of desktop calls and client actions, the same
 * kind of channel;
 * spread into RpcInstrumentation's table.
 */
export const FWAI_LOCAL_EXEC_RPC_AGGREGATES = {
  [M.localExecCardsList]: "local-exec",
  [M.localExecCardsSubscribe]: "local-exec",
  [M.localExecPendingApprovals]: "local-exec",
  [M.localExecReadLog]: "local-exec",
  [M.localExecDecide]: "local-exec",
  [M.localExecAbort]: "local-exec",
  [C.localExecServe]: "local-exec",
  [C.localExecReport]: "local-exec",
  [C.localExecUpdateStatus]: "local-exec",
  [C.localExecDevicesList]: "local-exec",
  [C.localExecDevicesSubscribe]: "local-exec",
  [FWAI_LOCAL_EXEC_WS_METHODS.localDeviceAuditList]: "local-device",
  [D.desktopServe]: "desktop-calls",
  [D.desktopRespond]: "desktop-calls",
  [A.clientActionsServe]: "client-actions",
  [A.clientActionsRespond]: "client-actions",
  [K.confirmCardsSubscribe]: "confirm-cards",
  [K.confirmCardsAnswer]: "confirm-cards",
} as const;
