// fwai: secrets asked for by the threads of a job world.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type OrchestrationV2ServerCommand, ProjectId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { withVault } from "../../vault/VaultService.testkit.ts";
import type { makeJobWorld } from "./jobWorld.testkit.ts";

type World = Effect.Success<typeof makeJobWorld>;

/** The real secret service on this world's threads, its values in a folder of their own. */
export const withSecrets = Effect.fnUntraced(function* (world: World) {
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: (threadId, fields, filter) =>
      // Yields like a real store, so two answers can both see a card that waits.
      Effect.yieldNow.pipe(
        Effect.andThen(world.projections.getThreadRecords(threadId, fields, filter)),
        Effect.map((records) => ({
          ...records,
          thread: { ...records.thread, projectId: ProjectId.make("project") },
        })),
        Effect.orDie,
      ) as never,
    dispatch: (command) =>
      Effect.gen(function* () {
        dispatched.push(command);
        if (command.type !== "secret_request.record") return {} as never;
        const { items } = world.threads.get(command.threadId)!;
        const index = items.findIndex((item) => item.id === command.turnItemId);
        if (items[index]!.secretStatus === "pending") {
          items[index] = { ...items[index]!, secretStatus: command.secretStatus };
          yield* world.tell("turn-item.updated", command.threadId, items[index]);
        }
        return {} as never;
      }),
  });
  const layerPlatform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
  const layerStore = ServerSecretStore.layer.pipe(
    Layer.provide(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, secretsDir: directory })),
      ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "job-asks-test-" }))),
    ),
  );
  const layerResolver = SecretResolver.layer({
    drivers: [],
    secretProviders: Effect.succeed({}),
  });
  const built = yield* Layer.build(
    SecretRequests.layer.pipe(
      Layer.provide(
        withVault(
          Layer.mergeAll(layerThreads, layerStore, layerResolver).pipe(
            Layer.provideMerge(layerPlatform),
          ),
        ),
      ),
    ),
  );
  return { secrets: Context.get(built, SecretRequests.SecretRequests), dispatched };
});
