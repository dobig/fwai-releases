import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AuthEnvironmentScope } from "@t3tools/contracts";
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

const desktop = {
  deviceType: "desktop",
  os: "macOS",
  browser: "Chrome",
  ipAddress: "127.0.0.1",
} as const;

/** A DPoP session with `scopes` and its media ticket, as a fwai Connect client holds. */
const dpopMediaTicket = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const key = makeDpopKey();
    const exchanged = yield* auth.exchangeBootstrapCredentialForAccessToken(
      "desktop-bootstrap-token",
      scopes,
      desktop,
      { proofKeyThumbprint: key.thumbprint },
    );
    expect(exchanged.token_type).toBe("DPoP");
    const session = yield* sessions.verify(exchanged.access_token);
    const media = yield* auth.issueWebSocketTicket(session, { use: "media" });
    return { sessionId: session.sessionId, ticket: Redacted.value(media.ticket) };
  });

const exportBundle = (sessionId: string, exportId = "0123456789abcdef0123456789abcdef") =>
  Effect.gen(function* () {
    const bundles = yield* ThreadCopyBundles.ThreadCopyBundles;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* bundles.create(exportId, sessionId, (outDir) =>
      fileSystem
        .writeFileString(path.join(outDir, "pack.bundle"), "# v2 git bundle\n")
        .pipe(Effect.as({ file: path.join(outDir, "pack.bundle"), value: null }), Effect.orDie),
    );
  });

const serveRoute = Effect.gen(function* () {
  const services = yield* Layer.build(
    HttpRouter.serve(ThreadCopyBundleRoute.layer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
  );
  return Context.get(services, HttpClient.HttpClient);
});

const withTicket = (url: string, ticket: string) => `${url}?wsTicket=${encodeURIComponent(ticket)}`;

it.effect("serves a bundle once, to the exporting session's media ticket only", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const exporter = yield* dpopMediaTicket([
      "orchestration:read",
      "orchestration:operate",
      "filesystem:read",
    ]);
    const client = yield* serveRoute;

    // Another session's export: this session holding its URL gets nothing, and spends nothing.
    const elsewhere = yield* exportBundle("session:elsewhere", "f".repeat(32));
    expect((yield* client.get(withTicket(elsewhere.downloadUrl, exporter.ticket))).status).toBe(
      404,
    );
    expect(
      yield* fileSystem.exists(
        path.join(config.stateDir, "fwai-thread-copy", `${"f".repeat(32)}.bundle`),
      ),
    ).toBe(true);

    const created = yield* exportBundle(exporter.sessionId);
    expect((yield* client.get(created.downloadUrl)).status).toBe(401);
    // A probe answers 405 and leaves the one download for the GET.
    const probe = yield* client.head(withTicket(created.downloadUrl, exporter.ticket));
    expect(probe.status).toBe(405);
    const first = yield* client.get(withTicket(created.downloadUrl, exporter.ticket));
    expect(first.status).toBe(200);
    expect(first.headers["content-type"]).toBe("application/x-git-bundle");
    expect(yield* first.text).toBe("# v2 git bundle\n");

    const second = yield* client.get(withTicket(created.downloadUrl, exporter.ticket));
    expect(second.status).toBe(404);
  }).pipe(Effect.scoped, Effect.provide(layerServices)),
);

it.effect("refuses a session without filesystem read", () =>
  Effect.gen(function* () {
    const operator = yield* dpopMediaTicket(["orchestration:read", "orchestration:operate"]);
    const created = yield* exportBundle(operator.sessionId);
    const client = yield* serveRoute;
    expect((yield* client.get(withTicket(created.downloadUrl, operator.ticket))).status).toBe(403);
  }).pipe(Effect.scoped, Effect.provide(layerServices)),
);

it.effect(
  "removes a taken bundle once the response is sent, even when its body is never read",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const bundles = yield* ThreadCopyBundles.ThreadCopyBundles;
      const exporter = yield* dpopMediaTicket([
        "orchestration:read",
        "orchestration:operate",
        "filesystem:read",
      ]);
      const created = yield* exportBundle(exporter.sessionId);
      const token = created.downloadUrl.split("/").at(-1)!;
      const taken = path.join(
        config.stateDir,
        "fwai-thread-copy",
        "0123456789abcdef0123456789abcdef.taken",
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          expect(yield* bundles.take(token, exporter.sessionId)).not.toBeNull();
          expect(yield* fileSystem.exists(taken)).toBe(true);
        }),
      );
      expect(yield* fileSystem.exists(taken)).toBe(false);
      expect(yield* Effect.scoped(bundles.take(token, exporter.sessionId))).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerServices)),
);
