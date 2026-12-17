import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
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

// Cloud history reads and rewrites workspace files: the owner's alone.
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
  [WS_METHODS.syncSnapshotsList, {}],
  [WS_METHODS.syncSnapshotsCreate, { root: "/workspace/app" }],
  [WS_METHODS.syncSnapshotsFileVersions, { root: "/workspace/app", path: "a.txt" }],
  [WS_METHODS.syncSnapshotsRestore, { snapshotId: "0123456789ab.20261213T100000000Z" }],
  [WS_METHODS.fwaiSyncListBindings, {}],
] as const;

describe("cloud history RPCs", () => {
  it.effect("refuse collaborators and let the owner through", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      for (const [method, payload] of calls) {
        const asCollaborator = yield* Effect.exit(
          policy.authorizeCall(collaborator, method, payload),
        );
        assert.isTrue(Exit.isFailure(asCollaborator), method);
        assert.isTrue(
          Exit.isSuccess(yield* Effect.exit(policy.authorizeCall(owner, method, payload))),
          method,
        );
      }
    }).pipe(Effect.provide(layerPolicy)),
  );

  it("need the file system scopes", () => {
    assert.strictEqual(RPC_REQUIRED_SCOPES[WS_METHODS.syncSnapshotsList], AuthFilesystemReadScope);
    assert.strictEqual(
      RPC_REQUIRED_SCOPES[WS_METHODS.syncSnapshotsFileVersions],
      AuthFilesystemReadScope,
    );
    assert.strictEqual(
      RPC_REQUIRED_SCOPES[WS_METHODS.syncSnapshotsCreate],
      AuthFilesystemWriteScope,
    );
    assert.strictEqual(
      RPC_REQUIRED_SCOPES[WS_METHODS.syncSnapshotsRestore],
      AuthFilesystemWriteScope,
    );
  });
});
