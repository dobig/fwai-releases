import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import { makeDpopKey } from "../../auth/dpop.testkit.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ThreadCopyBundleRoute from "./threadCopyBundleRoute.ts";
import * as ThreadCopyBundles from "./ThreadCopyBundles.ts";

// fwai Connect clients hold DPoP sessions; their media ticket is the one a bundle download uses.

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.map(ServerConfig.ServerConfig, (config) => ({
    ...config,
    desktopBootstrapToken: "desktop-bootstrap-token",
  })),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-thread-copy-route-" })));

const layerServices = Layer.mergeAll(
  ThreadCopyBundles.layer.pipe(Layer.provide(AssetSigner.layer)),
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerEnvironment.layerIdentity),
  ),
).pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("serves a bundle to a DPoP session's media ticket, and nothing without one", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const bundles = yield* ThreadCopyBundles.ThreadCopyBundles;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const key = makeDpopKey();
    const exchanged = yield* auth.exchangeBootstrapCredentialForAccessToken(
      "desktop-bootstrap-token",
      ["orchestration:read", "orchestration:operate"],
      { deviceType: "desktop", os: "macOS", browser: "Chrome", ipAddress: "127.0.0.1" },
      { proofKeyThumbprint: key.thumbprint },
    );
    expect(exchanged.token_type).toBe("DPoP");
    const session = yield* sessions.verify(exchanged.access_token);
    const media = yield* auth.issueWebSocketTicket(session, { use: "media" });

    const exportId = "0123456789abcdef0123456789abcdef";
    const created = yield* bundles.create(exportId, (outDir) =>
      fileSystem
        .writeFileString(path.join(outDir, "pack.bundle"), "# v2 git bundle\n")
        .pipe(Effect.as({ file: path.join(outDir, "pack.bundle"), value: null }), Effect.orDie),
    );

    const services = yield* Layer.build(
      HttpRouter.serve(ThreadCopyBundleRoute.layer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    );
    const client = Context.get(services, HttpClient.HttpClient);

    const withTicket = yield* client.get(
      `${created.downloadUrl}?wsTicket=${encodeURIComponent(Redacted.value(media.ticket))}`,
    );
    expect(withTicket.status).toBe(200);
    expect(yield* withTicket.text).toBe("# v2 git bundle\n");

    const anonymous = yield* client.get(created.downloadUrl);
    expect(anonymous.status).toBe(401);
  }).pipe(Effect.scoped, Effect.provide(layerServices)),
);
