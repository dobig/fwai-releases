import { assert, describe, it } from "@effect/vitest";
import {
  CLIENT_GUARDED_RPC_SCOPES,
  FWAI_NOTIFICATION_RPC_SCOPES,
  FWAI_NOTIFICATION_WS_METHODS,
  ThreadShareId,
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

// The notification center shows and acts on the owner's computers: the owner's alone (AGENTS.md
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

const M = FWAI_NOTIFICATION_WS_METHODS;
const ref = { deviceId: "0f8fad5b-d9cb-469f-a165-70867728950e", id: "sync-event:e1" };
const calls = [
  [M.notificationsServe, { device: { deviceId: ref.deviceId, name: "windows-exp" } }],
  [M.notificationsReport, { syncing: true, actions: [], info: [] }],
  [M.notificationsAnswer, { requestId: "r1", error: null }],
  [M.notificationsSubscribe, {}],
  [M.notificationsMarkRead, { items: [ref] }],
  [M.notificationsClear, { items: [ref] }],
  [M.notificationsAct, { ...ref, action: "confirmDeletions" }],
] as const;

describe("notification center RPCs", () => {
  it("covers every method", () => {
    assert.deepStrictEqual(
      [...new Set(calls.map(([method]) => method))].toSorted(),
      Object.values(M).toSorted(),
    );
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

  it("need their scopes on the server, and clients guard what users trigger", () => {
    for (const [method] of calls) {
      assert.strictEqual(RPC_REQUIRED_SCOPES[method], FWAI_NOTIFICATION_RPC_SCOPES[method], method);
    }
    for (const method of [
      M.notificationsSubscribe,
      M.notificationsMarkRead,
      M.notificationsClear,
      M.notificationsAct,
    ]) {
      assert.strictEqual(
        CLIENT_GUARDED_RPC_SCOPES[method],
        FWAI_NOTIFICATION_RPC_SCOPES[method],
        method,
      );
    }
  });
});
