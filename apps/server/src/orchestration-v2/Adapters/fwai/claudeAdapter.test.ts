import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { FWAI_GATEWAY_ROUTE_ENV } from "../../../fwaiGateway/routeEnv.ts";
import * as CodexManagedTokenBroker from "../../../provider/CodexManagedTokenBroker.ts";
import * as FwaiClaude from "./claudeAdapter.ts";

const hostServices = ServerConfig.layerTest(process.cwd(), { prefix: "fwai-claude-adapter-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const routeServices = Layer.mergeAll(
  Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
    endpoint: Effect.succeed("/tmp/t3-token-test/s"),
  }),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-claude-gateway")),
  }),
  Layer.succeed(HostProcess.Platform, "darwin"),
  hostServices,
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({ T3CODE_FWAI_GATEWAY_URL: "https://api-staging.fwai.space" }),
  ),
);

it.effect("gives a routed Claude instance the gateway's endpoint and key helper", () =>
  Effect.gen(function* () {
    const options = yield* FwaiClaude.gatewayOptions({ [FWAI_GATEWAY_ROUTE_ENV]: "1" });
    assert.equal(options.sdkSettings?.env.ANTHROPIC_BASE_URL, "https://api-staging.fwai.space");
    assert.include(options.sdkSettings?.apiKeyHelper, "__fwai-gateway-token");
    assert.deepEqual(yield* FwaiClaude.gatewayOptions({}), {});
  }).pipe(Effect.provide(routeServices)),
);

it.effect("leaves a routed instance unrouted when the token listener is unavailable", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* FwaiClaude.gatewayOptions({ [FWAI_GATEWAY_ROUTE_ENV]: "1" }), {});
  }).pipe(Effect.provide(hostServices)),
);

it.effect("restarts a live query after an API 400 unless it runs background work", () =>
  Effect.gen(function* () {
    const liveQuery = {};
    FwaiClaude.noteTurnResult(liveQuery, { subtype: "success", api_error_status: 429 });
    assert.isFalse(FwaiClaude.replacePending(liveQuery));
    FwaiClaude.noteTurnResult(liveQuery, { subtype: "success", api_error_status: 400 });
    assert.isTrue(FwaiClaude.replacePending(liveQuery));
    yield* FwaiClaude.keepIfBackgroundWork(liveQuery, () => Effect.succeed(false));
    assert.isTrue(FwaiClaude.replacePending(liveQuery));
    yield* FwaiClaude.keepIfBackgroundWork(liveQuery, () => Effect.succeed(true));
    assert.isFalse(FwaiClaude.replacePending(liveQuery));
    assert.isFalse(FwaiClaude.replacePending(null));
  }),
);
