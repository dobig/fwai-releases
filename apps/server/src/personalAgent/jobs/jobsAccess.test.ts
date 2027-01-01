import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  type AuthAccountPrincipal,
  CLIENT_GUARDED_RPC_SCOPES,
  FWAI_JOBS_RPC_SCOPES,
  FWAI_JOBS_WS_METHODS as M,
  ThreadShareId,
  WS_METHODS,
} from "@t3tools/contracts";
import { FWAI_FEATURE_STAGES } from "@t3tools/shared/fwaiFeatureStages";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as FwaiFeatureGate from "../../fwai/fwaiFeatureGate.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";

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
const methods = Object.values(M);

describe("fwai Bot's jobs", () => {
  it.effect("are the owner's alone, whatever was shared", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      for (const method of methods) {
        const call = (principal: AuthAccountPrincipal) =>
          Effect.exit(policy.authorizeCall(principal, method, { job: "J1", threadId: "thread" }));
        assert.isTrue(Exit.isFailure(yield* call(collaborator)), method);
        assert.isTrue(Exit.isSuccess(yield* call(owner)), method);
      }
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("leave the cards its tasks show to the owner to fill in", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      for (const method of [
        WS_METHODS.secretsAnswerRequest,
        WS_METHODS.secretsAnswerVaultApproval,
      ]) {
        const input = { threadId: "thread", turnItemId: "card" };
        const refused = yield* Effect.exit(policy.authorizeCall(collaborator, method, input));
        assert.isTrue(Exit.isFailure(refused), method);
        assert.isTrue(
          Exit.isSuccess(yield* Effect.exit(policy.authorizeCall(owner, method, input))),
          method,
        );
      }
    }).pipe(Effect.provide(layerPolicy)),
  );

  it("need their scopes on the server, and clients guard the change", () => {
    for (const method of methods) {
      assert.strictEqual(RPC_REQUIRED_SCOPES[method], FWAI_JOBS_RPC_SCOPES[method], method);
    }
    assert.strictEqual(CLIENT_GUARDED_RPC_SCOPES[M.jobsApply], FWAI_JOBS_RPC_SCOPES[M.jobsApply]);
  });

  it.effect("answer only where the feature is open", () =>
    Effect.gen(function* () {
      const gate = yield* FwaiFeatureGate.FwaiFeatureGate;
      for (const method of methods) {
        const call = (stage: "dev" | "off") =>
          Effect.exit(
            FwaiFeatureGate.refuseClosedFeatureRpc(method).pipe(
              Effect.provideService(FwaiFeatureGate.FwaiFeatureGate, {
                ...gate,
                environment: "dev",
                stages: stage === "off" ? {} : FWAI_FEATURE_STAGES,
              }),
            ),
          );
        assert.isTrue(Exit.isSuccess(yield* call("dev")), method);
        assert.isTrue(Exit.isFailure(yield* call("off")), method);
      }
    }),
  );
});
