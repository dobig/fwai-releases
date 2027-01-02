// fwai: the relay posts group chat bot deliveries and sync nudges here. Only a body the
// relay signed for this environment counts; the proof names the envelope and the body's hash, as
// for link and personal agent envelopes.
import { RELAY_CHAT_BOT_ENVELOPE_ROUTE, RelayChatBotDelivery } from "@t3tools/contracts";
import { RelayLinkDeliveryProofPayload } from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_LINK_DELIVERY_HEADER,
  RELAY_LINK_DELIVERY_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_ISSUER_SECRET, RELAY_URL_SECRET } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { sha256Hex } from "../link/linkEnvelopeRoute.ts";
import * as ChatBotService from "./ChatBotService.ts";

/** Twenty context messages of 16 KB in all, as JSON, well inside this. */
const MAX_ENVELOPE_BYTES = 256 * 1024;
const MAX_PROOF_AGE = "10 minutes";

const decodeDelivery = Schema.decodeUnknownOption(Schema.fromJsonString(RelayChatBotDelivery));

const readSecret = (secrets: ServerSecretStore.ServerSecretStore["Service"], name: string) =>
  secrets.get(name).pipe(
    Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

export const verifyChatBotDelivery = Effect.fn("chatBot.verifyDelivery")(function* (input: {
  readonly proof: string | undefined;
  readonly body: string;
}) {
  if (input.proof === undefined) return Option.none<RelayChatBotDelivery>();
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const publicKey = yield* readSecret(secrets, CLOUD_MINT_PUBLIC_KEY);
  const issuer = yield* readSecret(secrets, RELAY_ISSUER_SECRET);
  const relayIssuer = Option.isSome(issuer) ? issuer : yield* readSecret(secrets, RELAY_URL_SECRET);
  if (Option.isNone(publicKey) || Option.isNone(relayIssuer)) return Option.none();
  const environmentId = yield* environment.getEnvironmentId;
  const payload = yield* verifyRelayJwt(RelayLinkDeliveryProofPayload, {
    publicKey: publicKey.value,
    token: input.proof,
    typ: RELAY_LINK_DELIVERY_TYP,
    issuer: normalizeRelayIssuer(relayIssuer.value),
    audience: `t3-env:${environmentId}`,
    maxTokenAge: MAX_PROOF_AGE,
  }).pipe(Effect.option);
  if (
    Option.isNone(payload) ||
    payload.value.environmentId !== environmentId ||
    payload.value.bodySha256 !== (yield* sha256Hex(input.body))
  ) {
    return Option.none();
  }
  const delivery = decodeDelivery(input.body);
  if (
    Option.isNone(delivery) ||
    delivery.value.id !== payload.value.envelopeId ||
    delivery.value.targetEnvironmentId !== environmentId
  ) {
    return Option.none();
  }
  return delivery;
});

export const handlePost = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_ENVELOPE_BYTES)),
    Effect.option,
  );
  if (Option.isNone(body)) return HttpServerResponse.empty({ status: 413 });
  const delivery = yield* verifyChatBotDelivery({
    proof: request.headers[RELAY_LINK_DELIVERY_HEADER],
    body: body.value,
  }).pipe(Effect.orElseSucceed(() => Option.none<RelayChatBotDelivery>()));
  if (Option.isNone(delivery)) return HttpServerResponse.empty({ status: 401 });
  const service = yield* ChatBotService.ChatBotService;
  // A nudge is answered at once: the relay waits at most 2.5 s.
  if (delivery.value.type === "sync") {
    yield* service.receive(delivery.value).pipe(Effect.forkDetach);
    return HttpServerResponse.empty({ status: 202 });
  }
  // A delivery once it is held: a 2xx makes it `delivered`, and the relay's sync lists only
  // queued ones, so one this answer outlived would never run.
  const held = yield* service.receive(delivery.value).pipe(Effect.exit);
  if (Exit.isFailure(held)) {
    yield* Effect.logWarning("Chat bot delivery not held", { cause: held.cause });
    return HttpServerResponse.empty({ status: 503 });
  }
  return HttpServerResponse.empty({ status: 202 });
});

export const layer = HttpRouter.add("POST", RELAY_CHAT_BOT_ENVELOPE_ROUTE, handlePost);
