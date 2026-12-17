import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  CLIENT_GUARDED_RPC_SCOPES,
  ThreadShareId,
  WS_METHODS,
  type AuthAccountPrincipal,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";

// The device, its key thumbprint, the run-commands switch and the audit log belong to the
// computer's owner.
const layerPolicy = ThreadAccessPolicy.layer.pipe(
  Layer.provide(Layer.merge(ProjectStore.layer, ProjectionStore.layer)),
  Layer.provide(Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layerDigest)),
);

const collaborator: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: { id: "org-1", role: "member", projectIds: ["prj-a"] },
  shareIds: [ThreadShareId.make("share:any")],
};
const owner: AuthAccountPrincipal = { accountId: "user-alice", organization: null };

const calls = [
  [WS_METHODS.localDeviceGetState, {}],
  [WS_METHODS.localDeviceSubscribe, {}],
  [WS_METHODS.localDeviceSetEnabled, { enabled: false }],
  [WS_METHODS.localDeviceAuditList, { limit: 10 }],
] as const;

describe("local device RPCs", () => {
  it.effect("refuse collaborators and let the owner through", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      for (const [method, payload] of calls) {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(policy.authorizeCall(collaborator, method, payload))),
          method,
        );
        assert.isTrue(
          Exit.isSuccess(yield* Effect.exit(policy.authorizeCall(owner, method, payload))),
          method,
        );
      }
    }).pipe(Effect.provide(layerPolicy)),
  );

  it("read with the read scope and switch with settings write", () => {
    assert.strictEqual(
      RPC_REQUIRED_SCOPES[WS_METHODS.localDeviceGetState],
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      RPC_REQUIRED_SCOPES[WS_METHODS.localDeviceSubscribe],
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.localDeviceSetEnabled],
      AuthSettingsWriteScope,
    );
    assert.strictEqual(
      RPC_REQUIRED_SCOPES[WS_METHODS.localDeviceAuditList],
      AuthFilesystemReadScope,
    );
  });
});
