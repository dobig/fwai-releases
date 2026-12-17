import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CodexManagedTokenBroker from "../provider/CodexManagedTokenBroker.ts";

import {
  claudeGatewaySettings,
  claudeStatusEnvironment,
  codexGatewayStatus,
  withCodexGatewayLaunchArgs,
  codexGatewayLaunchArgs,
  withFwaiGatewayProject,
} from "./FwaiGatewayRoute.ts";
import { FWAI_GATEWAY_ROUTE_ENV, fwaiGatewayProjectFor } from "./routeEnv.ts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { checkCodexProviderStatus } from "../provider/CodexProvider.ts";

const route = {
  gatewayUrl: "https://api-staging.fwai.space",
  tokenCommand: "/Applications/fwai's app/fwai",
  tokenArgs: ["/srv/bin.mjs", "__fwai-gateway-token", "/tmp/t3-token-x/s", "env-1"],
};

describe("FwaiGatewayRoute", () => {
  it.effect("gives Claude the gateway endpoint, a quoted key helper and blank stale tokens", () =>
    Effect.gen(function* () {
      const settings = yield* claudeGatewaySettings(route).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provide(shimServices),
      );
      expect(settings.env).toEqual({
        ANTHROPIC_BASE_URL: "https://api-staging.fwai.space",
        ANTHROPIC_AUTH_TOKEN: "",
        ANTHROPIC_API_KEY: "",
      });
      expect(settings.apiKeyHelper).toBe(
        "ELECTRON_RUN_AS_NODE=1 '/Applications/fwai'\\''s app/fwai' '/srv/bin.mjs' '__fwai-gateway-token' '/tmp/t3-token-x/s' 'env-1'",
      );
    }),
  );

  it.effect("gives Claude on Windows a batch shim that starts the token command as Node", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const windowsRoute = {
        ...route,
        tokenCommand: "C:\\Program Files\\fwai\\fwai.exe",
        tokenArgs: ["C:\\fwai\\100%\\bin.mjs", "__fwai-gateway-token", "\\\\.\\pipe\\t3", "env-1"],
      };
      const settings = yield* claudeGatewaySettings(windowsRoute).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      const shimPath = settings.apiKeyHelper.slice(1, -1);
      expect(settings.apiKeyHelper).toBe(`"${shimPath}"`);
      expect(shimPath).toMatch(/fwai-gateway-token\.cmd$/);
      const shim = yield* fs.readFileString(shimPath);
      expect(shim).toBe(
        [
          "@echo off",
          "setlocal EnableExtensions DisableDelayedExpansion",
          'set "ELECTRON_RUN_AS_NODE=1"',
          '"C:\\Program Files\\fwai\\fwai.exe" "C:\\fwai\\100%%\\bin.mjs" "__fwai-gateway-token" "\\\\.\\pipe\\t3" "env-1"',
          "",
        ].join("\r\n"),
      );
      const before = yield* fs.stat(shimPath);
      yield* claudeGatewaySettings(windowsRoute).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      expect((yield* fs.stat(shimPath)).mtime).toEqual(before.mtime);
      const moved = {
        ...windowsRoute,
        tokenArgs: [...windowsRoute.tokenArgs.slice(0, 3), "env-2"],
      };
      yield* claudeGatewaySettings(moved).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      expect(yield* fs.readFileString(shimPath)).toContain('"env-2"');
    }).pipe(Effect.provide(shimServices)),
  );

  it("defines the Codex gateway provider as one -c override without the WebSocket", () => {
    const args = codexGatewayLaunchArgs(route);
    const [flag, value] = tokenizeCliArgs(args);
    expect(flag).toBe("-c");
    expect(value).toBe(
      `model_providers.fwai_gateway={name="fwai Gateway",base_url="https://api-staging.fwai.space/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false,env_http_headers={"X-FWAI-Project"="T3CODE_FWAI_GATEWAY_PROJECT"},auth={command="/Applications/fwai's app/fwai",args=["/srv/bin.mjs","__fwai-gateway-token","/tmp/t3-token-x/s","env-1"],timeout_ms=80000,refresh_interval_ms=0}}`,
    );
  });

  it("sends a thread's own quota project ahead of the environment default", () => {
    const environment = { T3CODE_FWAI_GATEWAY_PROJECT: "proj-default" };
    expect(fwaiGatewayProjectFor(environment, "proj-thread")).toBe("proj-thread");
    expect(fwaiGatewayProjectFor(environment, null)).toBe("proj-default");
    expect(fwaiGatewayProjectFor({}, undefined)).toBeNull();
    const settings = { apiKeyHelper: "x", env: { ANTHROPIC_BASE_URL: "https://gw" } };
    expect(withFwaiGatewayProject(settings, null)).toBe(settings);
    expect(withFwaiGatewayProject(settings, "proj-thread").env).toEqual({
      ANTHROPIC_BASE_URL: "https://gw",
      ANTHROPIC_CUSTOM_HEADERS: "X-FWAI-Project: proj-thread",
    });
  });

  it.effect("adds the gateway provider to the Codex driver's launch arguments when routed", () =>
    Effect.gen(function* () {
      const config = { binaryPath: "codex", launchArgs: "-c model=gpt-5.4" };
      const routed = yield* withCodexGatewayLaunchArgs(config).pipe(Effect.provide(routeServices));
      expect(routed.binaryPath).toBe("codex");
      expect(routed.launchArgs).toMatch(/^-c "model_providers\.fwai_gateway=.* -c model=gpt-5\.4$/);
      expect(
        yield* withCodexGatewayLaunchArgs(config).pipe(Effect.provide(NodeServices.layer)),
      ).toBe(config);
    }),
  );

  it.effect("checks a routed Codex instance on the gateway provider, signed in through it", () =>
    Effect.gen(function* () {
      const settings = {
        enabled: true,
        binaryPath: "codex",
        homePath: "",
        shadowHomePath: "",
        launchArgs: "-c model=gpt-5.4",
        customModels: [],
      };
      const routedEnv = { [FWAI_GATEWAY_ROUTE_ENV]: "1" };
      const routed = yield* codexGatewayStatus(settings, routedEnv).pipe(
        Effect.provide(routeServices),
      );
      expect(tokenizeCliArgs(routed.config.launchArgs).slice(2)).toEqual([
        "-c",
        'model_provider="fwai_gateway"',
        "-c",
        "model=gpt-5.4",
      ]);
      const unrouted = yield* codexGatewayStatus(settings, {}).pipe(Effect.provide(routeServices));
      expect(unrouted).toEqual({ config: settings, auth: undefined });

      // Codex with no login: OpenAI asks for one, a provider with requires_openai_auth=false not.
      const probe = (input: { readonly launchArgs?: string }) =>
        Effect.succeed({
          account: {
            account: null,
            requiresOpenaiAuth: !tokenizeCliArgs(input.launchArgs).includes(
              'model_provider="fwai_gateway"',
            ),
          },
          version: "0.177.4",
          models: [],
          skills: [],
        });
      const check = (status: typeof routed) =>
        checkCodexProviderStatus(status.config, probe, routedEnv, status.auth).pipe(
          Effect.scoped,
          Effect.provide(NodeServices.layer),
        );
      const signedIn = yield* check(routed);
      expect(signedIn.status).toBe("ready");
      expect(signedIn.auth).toMatchObject({
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "https://api-staging.fwai.space",
      });
      expect((yield* check(unrouted)).auth.status).toBe("unauthenticated");
    }),
  );

  it.effect("checks a routed Claude instance's sign-in against the gateway", () =>
    Effect.gen(function* () {
      const routed = {
        [FWAI_GATEWAY_ROUTE_ENV]: "1",
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      };
      const status = yield* claudeStatusEnvironment(routed).pipe(Effect.provide(routeServices));
      expect(status.ANTHROPIC_BASE_URL).toBe("https://api-staging.fwai.space");
      const unrouted = { ANTHROPIC_BASE_URL: "https://api.anthropic.com" };
      expect(yield* claudeStatusEnvironment(unrouted).pipe(Effect.provide(routeServices))).toBe(
        unrouted,
      );
    }),
  );
});

const shimServices = ServerConfig.layerTest(process.cwd(), { prefix: "fwai-gateway-shim-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const routeServices = Layer.mergeAll(
  Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
    endpoint: Effect.succeed("/tmp/t3-token-test/s"),
  }),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-gateway-route")),
  }),
  Layer.succeed(HostProcess.Platform, "darwin"),
  NodeServices.layer,
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({ T3CODE_FWAI_GATEWAY_URL: "https://api-staging.fwai.space" }),
  ),
);
