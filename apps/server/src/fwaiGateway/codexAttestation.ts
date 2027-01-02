import { isFwaiGatewayOrigin } from "@t3tools/shared/fwaiGateway";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { fwaiGatewayConfig } from "../fwai/fwaiPublicConfig.ts";
import { codexAttestationConfig, renewableExpiry } from "./attestationHeaders.ts";
import * as CodexAttestationRelay from "./CodexAttestationRelay.ts";
import * as FwaiAttestation from "./FwaiAttestation.ts";

const decodeProviders = Schema.decodeUnknownOption(
  Schema.Record(
    Schema.String,
    Schema.StructWithRest(Schema.Struct({ base_url: Schema.optionalKey(Schema.String) }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  ),
);

/** Sends the providers that can go that way through the loopback relay; the rest are returned. */
const relayConfig = Effect.fnUntraced(function* (
  providers: ReadonlyArray<readonly [string, { readonly base_url?: string }]>,
  environment: NodeJS.ProcessEnv,
) {
  const relay = yield* Effect.serviceOption(CodexAttestationRelay.CodexAttestationRelay);
  const config: Record<string, string> = {};
  const fixed: Array<string> = [];
  for (const [id, { base_url }] of providers) {
    const route = Option.isNone(relay)
      ? Option.none()
      : yield* relay.value.route(base_url ?? "", environment);
    if (Option.isNone(route)) {
      fixed.push(id);
      continue;
    }
    config[`model_providers.${id}.base_url`] = route.value.baseUrl;
    for (const [name, value] of Object.entries(route.value.headers)) {
      config[`model_providers.${id}.http_headers.${name}`] = value;
    }
  }
  return { config, fixed };
});

/**
 * Thread config that adds X-FWAI-Attestation to every Codex provider whose base URL is an fwai
 * gateway, whichever of them the thread uses (the user's own, e.g. fwai_app's `llm_gateway`, or
 * fwai's `fwai_gateway`), through the loopback relay or, without it, as a fixed header.
 * `effectiveConfig` is the app-server's `config/read` result.
 */
export const attestCodexThreadConfig = Effect.fn("FwaiAttestation.codexThreadConfig")(function* <E>(
  effectiveConfig: Effect.Effect<Readonly<Record<string, unknown>>, E>,
  claims: FwaiAttestation.FwaiAttestationClaims,
  /** Codex's own: it names the proxy Codex would use. */
  environment: NodeJS.ProcessEnv = {},
) {
  const none = { config: {} as Record<string, string>, expiresAtMs: null as number | null };
  const attestation = yield* Effect.serviceOption(FwaiAttestation.FwaiAttestation);
  if (Option.isNone(attestation)) return none;
  const config = yield* effectiveConfig.pipe(Effect.option);
  if (Option.isNone(config)) return none;
  const providers = decodeProviders(config.value.model_providers ?? {});
  if (Option.isNone(providers)) return none;
  const gatewayUrl = Option.match(yield* Effect.option(fwaiGatewayConfig), {
    onNone: () => null,
    onSome: (value) => value.gatewayUrl,
  });
  const gatewayProviders = Object.entries(providers.value).filter(
    ([id, provider]) =>
      id.length > 0 && !id.includes(".") && isFwaiGatewayOrigin(provider.base_url, gatewayUrl),
  );
  if (gatewayProviders.length === 0) return none;
  const relayed = yield* relayConfig(gatewayProviders, environment);
  // The relay signs every request, so only a fixed header needs a restart to renew.
  const unrenewed = { config: relayed.config, expiresAtMs: null as number | null };
  if (relayed.fixed.length === 0) return unrenewed;
  const signed = yield* attestation.value.sign(claims);
  if (Option.isNone(signed)) return unrenewed;
  return {
    config: { ...relayed.config, ...codexAttestationConfig(relayed.fixed, signed.value.token) },
    expiresAtMs: renewableExpiry(signed.value.expiresAtMs, yield* Clock.currentTimeMillis),
  };
});
