// oxlint-disable effecttsgo/node-builtin-import -- the main process signs its DPoP proofs with node:crypto.
import * as NodeCrypto from "node:crypto";

import { DpopProof } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";

/**
 * The main process's own P-256 key for desktop calls, kept in memory for this run. Its sessions
 * are `dpop-access-token` ones, so minting one never replaces the renderer's bearer session for
 * the same desktop bootstrap credential (EnvironmentAuth replaces per subject and method).
 */
export const makeDpopKey = Effect.sync((): DpopProof.DpopProofKey => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  return {
    publicJwk: { kty: "EC", crv: "P-256", x: jwk.x ?? "", y: jwk.y ?? "" },
    sign: (signingInput) =>
      Effect.sync(() =>
        NodeCrypto.sign("sha256", signingInput, { key: privateKey, dsaEncoding: "ieee-p1363" }),
      ),
  };
});
