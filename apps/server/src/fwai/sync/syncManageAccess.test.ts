import { assert, describe, it } from "@effect/vitest";
import {
  type AuthAccountPrincipal,
  CLIENT_GUARDED_RPC_SCOPES,
  FWAI_SYNC_MANAGE_RPC_SCOPES,
  FWAI_SYNC_MANAGE_WS_METHODS,
  ThreadShareId,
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

// A computer's sync channel drives the owner's folders: the owner's local servers alone (AGENTS.md
// rule 9), whatever thread a collaborator was given.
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

const M = FWAI_SYNC_MANAGE_WS_METHODS;
const calls = [
  [
    M.syncManageServe,
    { device: { deviceId: "0f8fad5b-d9cb-469f-a165-70867728950e", name: "laptop" } },
  ],
  [M.syncManageAnswer, { requestId: "r1", error: "nope" }],
] as const;

describe("computer sync channel RPCs", () => {
  it("covers every method", () => {
    assert.deepStrictEqual(calls.map(([method]) => method).toSorted(), Object.values(M).toSorted());
  });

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

  it("need filesystem:write on the server, and no client calls them", () => {
    for (const [method] of calls) {
      assert.strictEqual(RPC_REQUIRED_SCOPES[method], FWAI_SYNC_MANAGE_RPC_SCOPES[method], method);
      assert.isFalse(method in CLIENT_GUARDED_RPC_SCOPES, method);
    }
  });
});
