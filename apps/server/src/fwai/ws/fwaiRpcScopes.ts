import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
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
  [M.secretsAnswerVaultApproval]: AuthOrchestrationOperateScope,
} as const satisfies Readonly<Partial<Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>>>;
