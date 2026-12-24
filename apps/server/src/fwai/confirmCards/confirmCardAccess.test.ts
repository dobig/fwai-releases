import { assert, describe, it } from "@effect/vitest";
import {
  CLIENT_GUARDED_RPC_SCOPES,
  FWAI_CONFIRM_CARD_RPC_SCOPES,
  FWAI_CONFIRM_CARD_WS_METHODS,
  ThreadShareId,
  type AuthAccountPrincipal,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as FwaiConfirmCards from "./FwaiConfirmCards.ts";

// A confirm card is answered by the environment's owner alone (the permissions design §7c), and
// seen by them alone: a collaborator's session gets neither method, whatever it was shared.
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

const M = FWAI_CONFIRM_CARD_WS_METHODS;
const calls = [
  [M.confirmCardsSubscribe, {}],
  [M.confirmCardsAnswer, { cardId: "card-1", decision: "approve" }],
] as const;

describe("confirm card RPCs", () => {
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

  it("need their scopes on the server, and clients guard both", () => {
    for (const [method] of calls) {
      assert.strictEqual(RPC_REQUIRED_SCOPES[method], FWAI_CONFIRM_CARD_RPC_SCOPES[method], method);
      assert.strictEqual(
        CLIENT_GUARDED_RPC_SCOPES[method],
        FWAI_CONFIRM_CARD_RPC_SCOPES[method],
        method,
      );
    }
  });

  it.effect("the service itself shows a collaborator no cards", () =>
    Effect.gen(function* () {
      const service = yield* FwaiConfirmCards.FwaiConfirmCards;
      const refused = yield* service
        .subscribe({ principal: collaborator })
        .pipe(Stream.runHead, Effect.flip);
      assert.strictEqual(refused.reason, "not_owner");
      const seen = yield* service.subscribe({ principal: owner }).pipe(Stream.runHead);
      assert.deepStrictEqual(seen._tag === "Some" ? seen.value.cards : undefined, []);
    }).pipe(Effect.provide(FwaiConfirmCards.layer)),
  );
});
