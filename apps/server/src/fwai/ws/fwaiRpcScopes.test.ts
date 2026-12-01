import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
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
});
