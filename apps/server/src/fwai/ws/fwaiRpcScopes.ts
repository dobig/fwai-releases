import {
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
  FWAI_DESKTOP_RPC_SCOPES,
  FWAI_CLIENT_ACTIONS_RPC_SCOPES,
  FWAI_CLIENT_PREFERENCES_RPC_SCOPES,
  FWAI_JOBS_RPC_SCOPES,
  FWAI_LOCAL_EXEC_RPC_SCOPES,
  FWAI_NOTIFICATION_RPC_SCOPES,
  FWAI_PLUGIN_RPC_SCOPES,
  FWAI_SYNC_MANAGE_RPC_SCOPES,
  FWAI_WS_METHODS as M,
} from "@t3tools/contracts";

/** Scopes for fwai methods that clients do not guard; spread into upstream's RPC_REQUIRED_SCOPES. */
export const FWAI_RPC_REQUIRED_SCOPES = {
  [M.threadShareList]: AuthOrchestrationReadScope,
  [M.fwaiGatewaySubscribe]: AuthProvidersManageScope,
  [M.fwaiGatewayConnect]: AuthProvidersManageScope,
  [M.fwaiAttestationRegistration]: AuthProvidersManageScope,
  [M.fwaiAttestationReport]: AuthProvidersManageScope,
  [M.fwaiGatewayDisconnect]: AuthProvidersManageScope,
  [M.linksSubscribe]: AuthOrchestrationReadScope,
  [M.linksGetChain]: AuthOrchestrationReadScope,
  [M.personalAgentGetState]: AuthOrchestrationReadScope,
  [M.chatBotsState]: AuthOrchestrationReadScope,
  [M.chatBotsSubscribe]: AuthOrchestrationReadScope,
  // The owner's: collaborators are refused by ThreadAccessPolicy.
  [M.chatBotsDeliveryThread]: AuthOrchestrationReadScope,
  [M.secretsAnswerVaultApproval]: AuthOrchestrationOperateScope,
  // Cloud sync: only a session that may write the environment's files holds a binding.
  [M.fwaiSyncServe]: AuthFilesystemWriteScope,
  [M.fwaiSyncReportFlush]: AuthFilesystemWriteScope,
  [M.fwaiSyncSettle]: AuthFilesystemWriteScope,
  // Read-only sync status for web and mobile; collaborators are refused by ThreadAccessPolicy.
  [M.fwaiSyncListBindings]: AuthOrchestrationReadScope,
  // The local server's device and cloud link; collaborators are refused by ThreadAccessPolicy.
  [M.localDeviceGetState]: AuthOrchestrationReadScope,
  [M.localDeviceSubscribe]: AuthOrchestrationReadScope,
  [M.localDeviceAuditList]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localDeviceAuditList],
  // `run_on_local` cards; collaborators reach the first three on shared threads (ThreadAccessPolicy).
  [M.localExecCardsList]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecCardsList],
  [M.localExecCardsSubscribe]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecCardsSubscribe],
  [M.localExecReadLog]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecReadLog],
  [M.localExecPendingApprovals]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecPendingApprovals],
  // The channel a local server serves its computer on, and the computers the cloud knows; owner
  // sessions only (collaborators are refused by ThreadAccessPolicy, MCP clients by the scope).
  [M.localExecServe]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecServe],
  [M.localExecReport]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecReport],
  [M.localExecUpdateStatus]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecUpdateStatus],
  [M.localExecDevicesList]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecDevicesList],
  [M.localExecDevicesSubscribe]: FWAI_LOCAL_EXEC_RPC_SCOPES[M.localExecDevicesSubscribe],
  // A local server's notification channel; owner sessions only, like local execution's.
  [M.notificationsServe]: FWAI_NOTIFICATION_RPC_SCOPES[M.notificationsServe],
  [M.notificationsReport]: FWAI_NOTIFICATION_RPC_SCOPES[M.notificationsReport],
  [M.notificationsAnswer]: FWAI_NOTIFICATION_RPC_SCOPES[M.notificationsAnswer],
  // A desktop app on this computer serving this server; ThreadAccessPolicy refuses collaborators.
  [M.desktopServe]: FWAI_DESKTOP_RPC_SCOPES[M.desktopServe],
  [M.desktopRespond]: FWAI_DESKTOP_RPC_SCOPES[M.desktopRespond],
  // A local server's channel for the cloud's agents to drive its sync; owner sessions only.
  [M.syncManageServe]: FWAI_SYNC_MANAGE_RPC_SCOPES[M.syncManageServe],
  [M.syncManageAnswer]: FWAI_SYNC_MANAGE_RPC_SCOPES[M.syncManageAnswer],
  // What a client has in effect; owner sessions only (ThreadAccessPolicy).
  ...FWAI_CLIENT_PREFERENCES_RPC_SCOPES,
  // The client a run started from, serving its tools; owner sessions only (ThreadAccessPolicy).
  ...FWAI_CLIENT_ACTIONS_RPC_SCOPES,
  // fwai Bot's jobs; collaborators are refused by ThreadAccessPolicy.
  [M.jobsSubscribe]: FWAI_JOBS_RPC_SCOPES[M.jobsSubscribe],
  [M.jobsOlder]: FWAI_JOBS_RPC_SCOPES[M.jobsOlder],
  [M.jobsGet]: FWAI_JOBS_RPC_SCOPES[M.jobsGet],
  [M.jobsAsks]: FWAI_JOBS_RPC_SCOPES[M.jobsAsks],
  // Plugin state and its read bridge; collaborators are refused by ThreadAccessPolicy.
  [M.pluginsSubscribe]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsSubscribe],
  [M.pluginsList]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsList],
  [M.pluginsBridgeRead]: FWAI_PLUGIN_RPC_SCOPES[M.pluginsBridgeRead],
} as const satisfies Readonly<Partial<Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>>>;
