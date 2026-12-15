import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import { makeReplayServerConfig } from "../../../testkit/ProviderReplayHarness.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";

/**
 * The provider event ingestor over a replay harness's database and event sink. Upstream's harness
 * does not expose its own; fwai tests that normalize provider events build this one.
 */
export const layerProviderEventIngestor = (name: string) =>
  ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        RuntimeLayer.layerEventSink,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        GitVcsDriver.layer,
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: () => Effect.undefined,
        } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
      ).pipe(
        Layer.provideMerge(
          Layer.effect(ServerConfig.ServerConfig, makeReplayServerConfig(name).pipe(Effect.orDie)),
        ),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
