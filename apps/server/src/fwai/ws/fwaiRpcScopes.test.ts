import {
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthMcpClientAccess,
  mcpClientScopes,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";

describe("fwai RPC scopes", () => {
  it("lets vault reads use the read scope and keeps vault writes behind settings write", () => {
    for (const method of [
      WS_METHODS.vaultList,
      WS_METHODS.vaultMatchesForRequest,
      WS_METHODS.vaultSyncStatus,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
    for (const method of [
      WS_METHODS.vaultCreate,
      WS_METHODS.vaultUpdate,
      WS_METHODS.vaultDelete,
      WS_METHODS.vaultUsePreviousVersion,
      WS_METHODS.vaultSyncJoin,
      WS_METHODS.vaultSyncLeave,
      WS_METHODS.vaultSyncTurnOff,
      WS_METHODS.vaultSyncRotate,
      WS_METHODS.vaultSyncRevoke,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthSettingsWriteScope);
    }
    expect(requiredScopeForRpcMethod(WS_METHODS.secretsAnswerVaultApproval)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("lets run_on_local cards be read with the read scope and approved or stopped with operate", () => {
    for (const method of [
      WS_METHODS.localExecCardsList,
      WS_METHODS.localExecCardsSubscribe,
      WS_METHODS.localExecReadLog,
      WS_METHODS.localExecPendingApprovals,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
    for (const method of [WS_METHODS.localExecDecide, WS_METHODS.localExecAbort]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("keeps the local execution channel to sessions that may write files, which no MCP client holds", () => {
    for (const method of [
      WS_METHODS.localExecServe,
      WS_METHODS.localExecReport,
      WS_METHODS.localExecUpdateStatus,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthFilesystemWriteScope);
    }
    for (const access of AuthMcpClientAccess.literals) {
      expect(mcpClientScopes(access)).not.toContain(AuthFilesystemWriteScope);
    }
    for (const method of [WS_METHODS.localExecDevicesList, WS_METHODS.localExecDevicesSubscribe]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
  });
});
