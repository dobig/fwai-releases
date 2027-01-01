import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { FWAI_ATTESTATION_HEADER, isFwaiGatewayOrigin } from "@t3tools/shared/fwaiGateway";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { fwaiGatewayConfig } from "../fwai/fwaiPublicConfig.ts";
import { mergeCustomHeaderLines, renewableExpiry } from "./attestationHeaders.ts";
import * as FwaiAttestation from "./FwaiAttestation.ts";

/** The parts of one Claude settings file that decide where its requests go and how. */
export interface ClaudeSettingsLayer {
  readonly env?: Readonly<Record<string, unknown>>;
  readonly apiKeyHelper?: unknown;
}

const stringValue = (value: unknown) => (typeof value === "string" ? value : undefined);

/**
 * Adds X-FWAI-Attestation to a query's flag settings when Claude will send its requests to an
 * fwai gateway. `layers` are the settings files from highest precedence (local) to lowest (user);
 * flag settings beat them and they beat the process env, as in Claude Code. A key helper the user
 * configured makes the token unknown to fwai, so nothing is added then.
 */
export const attestClaudeSdkSettings = Effect.fn("FwaiAttestation.claudeSettings")(
  function* (input: {
    readonly sdkSettings: ClaudeSdkSettings | undefined;
    readonly layers: ReadonlyArray<ClaudeSettingsLayer>;
    readonly processEnv: NodeJS.ProcessEnv;
    readonly claims: FwaiAttestation.FwaiAttestationClaims;
  }) {
    const unchanged: {
      readonly sdkSettings: ClaudeSdkSettings | undefined;
      readonly expiresAtMs: number | null;
      /** Set when the query goes to a gateway: what live renewal starts from. */
      readonly renew?: { readonly headerLines: string; readonly expiresAtMs: number };
    } = { sdkSettings: input.sdkSettings, expiresAtMs: null };
    const attestation = yield* Effect.serviceOption(FwaiAttestation.FwaiAttestation);
    if (Option.isNone(attestation)) return unchanged;
    const flagEnv: Readonly<Record<string, unknown>> = input.sdkSettings?.env ?? {};
    const fromLayers = (key: string) =>
      input.layers
        .map((layer) => stringValue(layer.env?.[key]))
        .find((value) => value !== undefined);
    const userValue = (key: string) => fromLayers(key) ?? input.processEnv[key];
    const ownsKeyHelper = input.sdkSettings?.apiKeyHelper !== undefined;
    if (!ownsKeyHelper && input.layers.some((layer) => layer.apiKeyHelper !== undefined)) {
      return unchanged;
    }
    const baseUrl = stringValue(flagEnv.ANTHROPIC_BASE_URL) ?? userValue("ANTHROPIC_BASE_URL");
    const configured = yield* Effect.option(fwaiGatewayConfig);
    const gatewayUrl = Option.match(configured, {
      onNone: () => null,
      onSome: (config) => config.gatewayUrl,
    });
    if (!isFwaiGatewayOrigin(baseUrl, gatewayUrl)) return unchanged;
    // Later lines win in Claude Code, so fwai's own flag headers follow the user's.
    const headerLines = [
      userValue("ANTHROPIC_CUSTOM_HEADERS"),
      stringValue(flagEnv.ANTHROPIC_CUSTOM_HEADERS),
    ]
      .filter((value): value is string => value !== undefined && value.length > 0)
      .join("\n");
    const signed = yield* attestation.value.sign(input.claims);
    // Unsigned for now: the running process gets a header once a key is registered.
    if (Option.isNone(signed)) return { ...unchanged, renew: { headerLines, expiresAtMs: 0 } };
    return {
      sdkSettings: {
        ...input.sdkSettings,
        env: {
          ...input.sdkSettings?.env,
          ANTHROPIC_CUSTOM_HEADERS: mergeCustomHeaderLines(headerLines, {
            [FWAI_ATTESTATION_HEADER]: signed.value.token,
          }),
        },
      } satisfies ClaudeSdkSettings,
      expiresAtMs: renewableExpiry(signed.value.expiresAtMs, yield* Clock.currentTimeMillis),
      renew: { headerLines, expiresAtMs: signed.value.expiresAtMs },
    };
  },
);
