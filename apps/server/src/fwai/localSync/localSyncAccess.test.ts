import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemWriteScope,
  FWAI_LOCAL_SYNC_WS_METHODS,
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

// Cloud sync on this computer reads and writes its folders: the owner's alone (AGENTS.md rule 9).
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

const M = FWAI_LOCAL_SYNC_WS_METHODS;
const calls = [
  [M.localSyncSubscribe, {}],
  [M.localSyncCommand, { type: "list" }],
  [
    M.localSyncCommand,
    {
      type: "create",
      input: {
        localPath: "/Users/alice/app",
        environmentId: "env-1",
        remotePath: "/workspace/app",
      },
    },
  ],
  [M.localSyncCommand, { type: "confirmDeletions", bindingId: "bindingone" }],
] as const;

describe("local sync RPCs", () => {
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

  it("need filesystem write", () => {
    for (const [method] of calls) {
      assert.strictEqual(RPC_REQUIRED_SCOPES[method], AuthFilesystemWriteScope, method);
    }
  });
});
