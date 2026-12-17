import {
  FWAI_DEFAULT_CLIENT_ID,
  FWAI_DEFAULT_GATEWAY_URL,
  normalizeFwaiGatewayUrl,
  type FwaiGatewayConfig,
} from "@t3tools/shared/fwaiGateway";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_FWAI_GATEWAY_URL__: string | undefined;
declare const __T3CODE_BUILD_FWAI_CLIENT_ID__: string | undefined;
declare const __T3CODE_BUILD_FWAI_CLOUD_URL__: string | undefined;

const readBuildTimeValue = (value: string | undefined): string =>
  typeof value === "undefined" ? "" : value.trim();

const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? ""
    : (normalizeSecureRelayUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");
const buildTimeFwaiGatewayUrl = readBuildTimeValue(
  typeof __T3CODE_BUILD_FWAI_GATEWAY_URL__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_FWAI_GATEWAY_URL__,
);
const buildTimeFwaiClientId = readBuildTimeValue(
  typeof __T3CODE_BUILD_FWAI_CLIENT_ID__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_FWAI_CLIENT_ID__,
);

function validateFwaiGatewayUrl(value: string) {
  const gatewayUrl = normalizeFwaiGatewayUrl(value);
  return gatewayUrl === null
    ? Effect.fail(
        new Config.ConfigError(
          new Schema.SchemaError(
            new SchemaIssue.InvalidValue({
              message:
                "fwai gateway URL must be an absolute HTTPS origin (or HTTP loopback origin).",
            }),
          ),
        ),
      )
    : Effect.succeed(gatewayUrl);
}

const publicValueConfig = (name: string, fallback: string) =>
  Config.NonEmptyString(name).pipe(
    Config.withDefault(fallback),
    Config.map((value) => value.trim()),
  );

export function makeFwaiGatewayConfig({
  gatewayUrlFallback = buildTimeFwaiGatewayUrl || FWAI_DEFAULT_GATEWAY_URL,
  clientIdFallback = buildTimeFwaiClientId || FWAI_DEFAULT_CLIENT_ID,
}: {
  readonly gatewayUrlFallback?: string;
  readonly clientIdFallback?: string;
} = {}): Config.Config<FwaiGatewayConfig> {
  return Config.all({
    gatewayUrl: publicValueConfig("T3CODE_FWAI_GATEWAY_URL", gatewayUrlFallback).pipe(
      Config.mapEffect(validateFwaiGatewayUrl),
    ),
    clientId: publicValueConfig("T3CODE_FWAI_CLIENT_ID", clientIdFallback),
  });
}

export const fwaiGatewayConfig = makeFwaiGatewayConfig();

// Upstream's hasCloudPublicConfig also requires Clerk keys; fwai signs in through the gateway.
export const fwaiHasCloudPublicConfig = Boolean(
  normalizeSecureRelayUrl(process.env.T3CODE_RELAY_URL ?? "") ?? buildTimeRelayUrl,
);

const buildTimeFwaiCloudUrl = readBuildTimeValue(
  typeof __T3CODE_BUILD_FWAI_CLOUD_URL__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_FWAI_CLOUD_URL__,
);

/** Where this server finds and reaches its account's cloud environment; null when unset. */
export interface FwaiCloudLinkConfig {
  /** Origin of `fwai-cloud serve`. */
  readonly cloudUrl: string | null;
  readonly relayUrl: string | null;
}

export const fwaiCloudLinkConfig: Config.Config<FwaiCloudLinkConfig> = Config.all({
  cloudUrl: Config.String("T3CODE_FWAI_CLOUD_URL").pipe(
    Config.withDefault(buildTimeFwaiCloudUrl),
    Config.map(normalizeFwaiGatewayUrl),
  ),
  relayUrl: Config.String("T3CODE_RELAY_URL").pipe(
    Config.withDefault(buildTimeRelayUrl),
    Config.map((value) => normalizeSecureRelayUrl(value)),
  ),
});
