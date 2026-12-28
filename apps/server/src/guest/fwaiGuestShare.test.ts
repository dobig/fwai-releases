import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as GuestShareService from "./GuestShareService.ts";

/** In-memory services holding only the members creating a link reaches. */
const inMemory = <I, S>(tag: Context.Key<I, S>, members: Partial<S>) =>
  Layer.succeed(tag, members as S);

it.effect("never opens a guest link on the personal agent's window or a request's thread", () => {
  const dispatched: Array<string> = [];
  const layer = GuestShareService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        inMemory(Orchestrator.OrchestratorV2, {
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] };
            }),
          getThreadRecords: () => Effect.succeed({ thread: { guestShare: null } } as never),
        }),
        inMemory(CommandOutputHub.CommandOutputHub, {}),
        inMemory(ProviderRegistry.ProviderRegistry, {}),
        inMemory(CloudManagedEndpointRuntime, {
          inspectConnector: Effect.succeed({ hostname: "env.fwai.test" } as never),
        }),
        ServerSettings.layerTest({ guestSharingEnabled: true }),
        inMemory(AnalyticsService.AnalyticsService, {}),
        ServerSecretStore.layer,
        DocumentText.layer,
      ),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-guest-share-" })),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.gen(function* () {
    const service = yield* GuestShareService.GuestShareService;
    const reasonFor = (id: string) =>
      service.create({ threadId: ThreadId.make(id) }).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
      );
    expect(yield* reasonFor("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21")).toBe(
      "thread_unavailable",
    );
    expect(yield* reasonFor("personal-agent-req-areq_1")).toBe("thread_unavailable");
    expect(dispatched).toEqual([]);
    // Approved work is the owner's thread: it gets as far as opening one.
    yield* reasonFor("personal-agent-work-areq_1");
    expect(dispatched).toEqual(["thread.guest-share.open"]);
  }).pipe(Effect.provide(layer));
});
