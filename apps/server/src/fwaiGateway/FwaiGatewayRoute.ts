import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { fwaiGatewayConfig } from "../fwai/fwaiPublicConfig.ts";
import * as CodexManagedTokenBroker from "../provider/CodexManagedTokenBroker.ts";
import { COMMAND_TIMEOUT_MS } from "../provider/CodexManagedTokenProtocol.ts";
import {
  CODEX_GATEWAY_PROVIDER_ID,
  FWAI_GATEWAY_PROJECT_ENV,
  FWAI_GATEWAY_PROJECT_HEADER,
  isFwaiGatewayRouted,
} from "./routeEnv.ts";
import { ensureFwaiGatewayTokenShim } from "./fwaiGatewayTokenShim.ts";

export interface FwaiGatewayRoute {
  readonly gatewayUrl: string;
  readonly tokenCommand: string;
  readonly tokenArgs: ReadonlyArray<string>;
}

/**
 * None when the gateway config or the private token listener is unavailable (tests, CLI-only
 * hosts); routing then cannot authenticate and the instance runs unrouted.
 */
export const resolveFwaiGatewayRoute = Effect.fn("FwaiGatewayRoute.resolve")(function* () {
  const broker = yield* Effect.serviceOption(CodexManagedTokenBroker.CodexManagedTokenBroker);
  const identity = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  if (Option.isNone(broker) || Option.isNone(identity)) return Option.none<FwaiGatewayRoute>();
  const endpoint = yield* broker.value.endpoint.pipe(Effect.option);
  const config = yield* Effect.option(fwaiGatewayConfig);
  if (Option.isNone(endpoint) || Option.isNone(config)) return Option.none<FwaiGatewayRoute>();
  const environmentId = yield* identity.value.getEnvironmentId;
  const invocation = yield* resolveSelfInvocation();
  return Option.some<FwaiGatewayRoute>({
    gatewayUrl: config.value.gatewayUrl,
    tokenCommand: invocation.command,
    tokenArgs: selfInvocationArgs(invocation, [
      "__fwai-gateway-token",
      endpoint.value,
      environmentId,
    ]),
  });
});

const quotePosix = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const quoteWindows = (value: string) => `"${value.replaceAll('"', '""')}"`;

/**
 * Flag settings outrank the user's settings.json, so a token another tool wrote there (fwai_app's
 * forwarding writes ANTHROPIC_AUTH_TOKEN) cannot replace the helper's. Claude sends
 * ANTHROPIC_AUTH_TOKEN ahead of the helper's key unless it is blanked.
 */
export const claudeGatewaySettings = Effect.fn("FwaiGatewayRoute.claudeSettings")(function* (
  route: FwaiGatewayRoute,
) {
  // Claude runs the helper through a shell and no longer inherits ELECTRON_RUN_AS_NODE, so under
  // Electron the helper sets it; cmd.exe cannot parse `VAR=1 command`, hence a batch file there.
  const apiKeyHelper =
    (yield* HostProcess.Platform) === "win32"
      ? quoteWindows(yield* ensureFwaiGatewayTokenShim(route.tokenCommand, route.tokenArgs))
      : `ELECTRON_RUN_AS_NODE=1 ${[route.tokenCommand, ...route.tokenArgs].map(quotePosix).join(" ")}`;
  return {
    apiKeyHelper,
    env: {
      ANTHROPIC_BASE_URL: route.gatewayUrl,
      ANTHROPIC_AUTH_TOKEN: "",
      ANTHROPIC_API_KEY: "",
    },
  };
});

/** Adds the quota project header to Claude's gateway flag settings; the gateway checks membership. */
export const withFwaiGatewayProject = <S extends { readonly env?: Record<string, string> }>(
  settings: S,
  projectId: string | null,
): S =>
  projectId === null
    ? settings
    : {
        ...settings,
        env: {
          ...settings.env,
          ANTHROPIC_CUSTOM_HEADERS: `${FWAI_GATEWAY_PROJECT_HEADER}: ${projectId}`,
        },
      };

/**
 * Defines the gateway provider on every Codex launch, routed or not, so threads started through
 * the gateway still resume after routing is turned off. Custom providers skip the Responses
 * WebSocket, which the gateway does not serve.
 */
export const codexGatewayLaunchArgs = (route: FwaiGatewayRoute) =>
  `-c ${JSON.stringify(
    `model_providers.${CODEX_GATEWAY_PROVIDER_ID}={name="fwai Gateway",base_url=${JSON.stringify(
      `${route.gatewayUrl}/v1`,
    )},wire_api="responses",requires_openai_auth=false,supports_websockets=false,env_http_headers={${JSON.stringify(
      FWAI_GATEWAY_PROJECT_HEADER,
    )}=${JSON.stringify(FWAI_GATEWAY_PROJECT_ENV)}},auth={command=${JSON.stringify(
      route.tokenCommand,
    )},args=${JSON.stringify(route.tokenArgs)},timeout_ms=${COMMAND_TIMEOUT_MS},refresh_interval_ms=0}}`,
  )}`;

/** Claude's `--settings` launch argument sits beneath the gateway's settings, env included. */
export const withFwaiGatewayOverLaunchSettings = <S extends { readonly env?: unknown }>(
  launchSettings: S | undefined,
  gatewaySettings: S | undefined,
): S | undefined =>
  launchSettings === undefined || gatewaySettings === undefined
    ? (gatewaySettings ?? launchSettings)
    : {
        ...launchSettings,
        ...gatewaySettings,
        env: {
          ...(launchSettings.env as Record<string, unknown> | undefined),
          ...(gatewaySettings.env as Record<string, unknown> | undefined),
        },
      };

/** The Codex driver's config with the gateway provider defined, when a route resolves. */
export const withCodexGatewayLaunchArgs = Effect.fn("FwaiGatewayRoute.codexLaunchArgs")(function* <
  C extends { readonly launchArgs: string },
>(config: C) {
  return Option.match(yield* resolveFwaiGatewayRoute(), {
    onNone: () => config,
    onSome: (route): C => ({
      ...config,
      launchArgs: [codexGatewayLaunchArgs(route), config.launchArgs].join(" ").trim(),
    }),
  });
});

/**
 * A routed Codex instance is probed on the gateway provider and signed in through it: without
 * this the probe asks the default OpenAI provider and a host with no `codex login` (a cloud
 * container) reads as signed out, with no models.
 */
export const codexGatewayStatus = Effect.fn("FwaiGatewayRoute.codexStatus")(function* <
  C extends { readonly launchArgs: string },
>(config: C, processEnv: NodeJS.ProcessEnv) {
  const unrouted = { config, auth: undefined };
  if (!isFwaiGatewayRouted(processEnv)) return unrouted;
  return Option.match(yield* resolveFwaiGatewayRoute(), {
    onNone: () => unrouted,
    onSome: (route) => ({
      config: {
        ...config,
        launchArgs: [
          codexGatewayLaunchArgs(route),
          `-c ${JSON.stringify(`model_provider=${JSON.stringify(CODEX_GATEWAY_PROVIDER_ID)}`)}`,
          config.launchArgs,
        ]
          .join(" ")
          .trim(),
      },
      auth: {
        status: "authenticated" as const,
        type: "customEndpoint",
        label: "Custom API endpoint",
        endpoint: new URL(route.gatewayUrl).origin,
      },
    }),
  });
});

/** A routed Claude instance authenticates through the gateway, not the user's Claude sign-in. */
export const claudeStatusEnvironment = Effect.fn("FwaiGatewayRoute.claudeStatusEnvironment")(
  function* (processEnv: NodeJS.ProcessEnv) {
    if (!isFwaiGatewayRouted(processEnv)) return processEnv;
    return Option.match(yield* resolveFwaiGatewayRoute(), {
      onNone: () => processEnv,
      onSome: (route) => ({ ...processEnv, ANTHROPIC_BASE_URL: route.gatewayUrl }),
    });
  },
);
