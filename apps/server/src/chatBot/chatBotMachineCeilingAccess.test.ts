import { assert, describe, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  type AuthAccountPrincipal,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  FWAI_WS_METHODS,
  ThreadShareId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "../threadShare/ThreadAccessPolicy.ts";

// The machine ceiling bounds what every group AI does on its owner's computer: only the owner's
// own sessions that may change access read or set it, never a collaborator in a shared thread.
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
  [FWAI_WS_METHODS.chatBotsMachineCeiling, {}],
  [FWAI_WS_METHODS.chatBotsSetMachineCeiling, { ceiling: DEFAULT_CHAT_BOT_MACHINE_CEILING }],
  [
    FWAI_WS_METHODS.chatBotsAllowOnce,
    {
      botId: "bot-1",
      requestId: "card-1",
      deliveryIds: ["delivery-1"],
      fwai: ["fwai.projects.read"],
      expiresAt: "2999-01-01T00:00:00.000Z",
    },
  ],
] as const;

describe("the machine ceiling", () => {
  it.effect("is refused to collaborators and lets the owner through", () =>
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

  it("needs access:write, reading it included", () => {
    for (const [method] of calls) {
      assert.strictEqual(RPC_REQUIRED_SCOPES[method], AuthAccessWriteScope, method);
    }
  });
});
