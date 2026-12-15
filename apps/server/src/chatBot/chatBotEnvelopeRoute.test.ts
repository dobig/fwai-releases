import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, type RelayChatBotDelivery } from "@t3tools/contracts";
import { RELAY_LINK_DELIVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_ISSUER_SECRET } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { sha256Hex } from "../link/linkEnvelopeRoute.ts";
import { verifyChatBotDelivery } from "./chatBotEnvelopeRoute.ts";

const environmentId = EnvironmentId.make("env-server");
const relayIssuer = "https://relay.example.test";
const mintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const secrets: ReadonlyMap<string, string> = new Map([
  [CLOUD_MINT_PUBLIC_KEY, mintKeys.publicKey],
  [RELAY_ISSUER_SECRET, relayIssuer],
]);

const layer = Layer.mergeAll(
  PlatformNodeCrypto.layer,
  Layer.mock(ServerSecretStore.ServerSecretStore)({
    get: (name) =>
      Effect.succeed(
        Option.map(Option.fromUndefinedOr(secrets.get(name)), (value) =>
          new TextEncoder().encode(value),
        ),
      ),
  }),
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(environmentId),
  }),
);

const delivery: RelayChatBotDelivery = {
  type: "sync",
  id: "sync-1",
  targetEnvironmentId: environmentId,
  receivedAt: "2026-12-05T00:00:00.000Z",
};

const proofFor = (
  body: string,
  claims: { readonly environmentId?: string; readonly envelopeId?: string } = {},
) =>
  Effect.gen(function* () {
    return yield* signRelayJwt({
      privateKey: mintKeys.privateKey,
      typ: RELAY_LINK_DELIVERY_TYP,
      payload: {
        iss: relayIssuer,
        aud: `t3-env:${claims.environmentId ?? environmentId}`,
        sub: environmentId,
        jti: "proof-1",
        iat: 0,
        exp: 300,
        environmentId: claims.environmentId ?? environmentId,
        envelopeId: claims.envelopeId ?? delivery.id,
        bodySha256: yield* sha256Hex(body),
      },
    });
  });

// Only a body the relay signed for this environment reaches the group chat service.
it.effect("takes only a chat bot post the relay signed for this exact body and environment", () =>
  Effect.gen(function* () {
    const body = JSON.stringify(delivery);
    const accepted = yield* verifyChatBotDelivery({ proof: yield* proofFor(body), body });
    assert.strictEqual(Option.getOrUndefined(accepted)?.id, "sync-1");
    const other = JSON.stringify({ ...delivery, targetEnvironmentId: "env-other" });
    assert.isTrue(
      Option.isNone(yield* verifyChatBotDelivery({ proof: yield* proofFor(body), body: other })),
    );
    assert.isTrue(Option.isNone(yield* verifyChatBotDelivery({ proof: undefined, body })));
    assert.isTrue(
      Option.isNone(
        yield* verifyChatBotDelivery({
          proof: yield* proofFor(body, { environmentId: "env-other" }),
          body,
        }),
      ),
    );
    assert.isTrue(
      Option.isNone(
        yield* verifyChatBotDelivery({ proof: yield* proofFor(body, { envelopeId: "x" }), body }),
      ),
    );
  }).pipe(Effect.provide(layer)),
);
