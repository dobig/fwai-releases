// fwai: the relay wakes this environment here when deliveries wait; the environment answers by
// syncing. The body is always `{}` and carries nothing, so only the relay's signature for this
// environment counts, as for link envelopes; no user session reaches this route.
import {
  RELAY_MESSAGES_WAKE_BODY,
  RELAY_MESSAGES_WAKE_ENVELOPE_ID,
  RELAY_MESSAGES_WAKE_ROUTE,
} from "@t3tools/contracts/fwai/relayApi";
import { RelayLinkDeliveryProofPayload } from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_LINK_DELIVERY_HEADER,
  RELAY_LINK_DELIVERY_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import {
  CLOUD_MINT_PUBLIC_KEY,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../../cloud/config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { sha256Hex } from "../../link/linkEnvelopeRoute.ts";
import { RelayMessageChannel } from "./RelayMessageChannel.ts";

const MAX_BODY_BYTES = 1024;
const MAX_PROOF_AGE = "10 minutes";
const MAX_PROOF_AGE_MS = 10 * 60_000;
const SEEN_PROOFS_MAX = 1024;

/**
 * Proof ids seen within their lifetime, so a replayed wake does not cut the channel's backoff
 * short. One environment per server process; past the bound the oldest are forgotten.
 */
const seenProofs = new Map<string, number>();

export const firstUse = (jti: string, at: number) => {
  for (const [seen, until] of seenProofs) {
    if (until > at && seenProofs.size < SEEN_PROOFS_MAX) break;
    seenProofs.delete(seen);
  }
  if (seenProofs.has(jti)) return false;
  seenProofs.set(jti, at + MAX_PROOF_AGE_MS);
  return true;
};

const readSecret = (secrets: ServerSecretStore.ServerSecretStore["Service"], name: string) =>
  secrets.get(name).pipe(
    Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** The relay signed this exact body, for this environment, as a wake: the proof's id, or `null`. */
export const verifyWakeProof = Effect.fn("relayMessages.verifyWakeProof")(function* (input: {
  readonly proof: string | undefined;
  readonly body: string;
  readonly publicKey: string;
  readonly issuer: string;
  readonly environmentId: string;
}) {
  if (input.proof === undefined || input.body !== RELAY_MESSAGES_WAKE_BODY) return null;
  const payload = yield* verifyRelayJwt(RelayLinkDeliveryProofPayload, {
    publicKey: input.publicKey,
    token: input.proof,
    typ: RELAY_LINK_DELIVERY_TYP,
    issuer: normalizeRelayIssuer(input.issuer),
    audience: `t3-env:${input.environmentId}`,
    maxTokenAge: MAX_PROOF_AGE,
  }).pipe(Effect.option);
  return Option.isSome(payload) &&
    payload.value.environmentId === input.environmentId &&
    payload.value.envelopeId === RELAY_MESSAGES_WAKE_ENVELOPE_ID &&
    payload.value.bodySha256 === (yield* sha256Hex(input.body))
    ? payload.value.jti
    : null;
});

const verifyWake = Effect.fn("relayMessages.verifyWake")(function* (input: {
  readonly proof: string | undefined;
  readonly body: string;
}) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const publicKey = yield* readSecret(secrets, CLOUD_MINT_PUBLIC_KEY);
  const issuer = yield* readSecret(secrets, RELAY_ISSUER_SECRET);
  const relayIssuer = Option.isSome(issuer) ? issuer : yield* readSecret(secrets, RELAY_URL_SECRET);
  if (Option.isNone(publicKey) || Option.isNone(relayIssuer)) return null;
  return yield* verifyWakeProof({
    ...input,
    publicKey: publicKey.value,
    issuer: relayIssuer.value,
    environmentId: yield* environment.getEnvironmentId,
  });
});

const handlePost = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.option,
  );
  if (Option.isNone(body)) return HttpServerResponse.empty({ status: 413 });
  const verified = yield* verifyWake({
    proof: request.headers[RELAY_LINK_DELIVERY_HEADER],
    body: body.value,
  }).pipe(Effect.orElseSucceed(() => null));
  if (verified === null) return HttpServerResponse.empty({ status: 401 });
  if (firstUse(verified, yield* Clock.currentTimeMillis)) yield* (yield* RelayMessageChannel).wake;
  return HttpServerResponse.empty({ status: 202 });
});

export const layer = HttpRouter.add("POST", RELAY_MESSAGES_WAKE_ROUTE, handlePost);
