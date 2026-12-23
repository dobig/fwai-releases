// fwai: a local grant is a one-time code bound to the desktop's key, in a file only this server's
// user can read, and the route that writes it serves only direct connections from this computer.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpServerRequest } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { DESKTOP_LOCAL_GRANT_SUBJECT } from "./FwaiDesktopCalls.ts";
import * as FwaiDesktopLocalGrant from "./FwaiDesktopLocalGrant.ts";
import { isDesktopProcessRequest, isDirectLoopbackRequest } from "./localGrantRoute.ts";

const layerGrants = FwaiDesktopLocalGrant.layer.pipe(
  Layer.provideMerge(PairingGrantStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-desktop-grant-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layerGrants)("FwaiDesktopLocalGrants", (it) => {
  it.effect("writes a code only the desktop's key spends, readable by this user only", () =>
    Effect.gen(function* () {
      const grants = yield* FwaiDesktopLocalGrant.FwaiDesktopLocalGrants;
      const pairing = yield* PairingGrantStore.PairingGrantStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;

      const grant = yield* grants.issue("desktop-key");
      assert.strictEqual(path.dirname(path.dirname(grant.path)), config.stateDir);
      if (path.sep === "/") {
        assert.strictEqual((yield* fileSystem.stat(grant.path)).mode & 0o777, 0o600);
        assert.strictEqual((yield* fileSystem.stat(path.dirname(grant.path))).mode & 0o777, 0o700);
      }
      const code = yield* fileSystem.readFileString(grant.path);

      const otherKey = yield* Effect.flip(
        pairing.consume(code, { proofKeyThumbprint: "someone-else" }),
      );
      assert.strictEqual(otherKey._tag, "BootstrapCredentialProofKeyMismatchError");
      const spent = yield* pairing.consume(code, { proofKeyThumbprint: "desktop-key" });
      assert.strictEqual(spent.subject, DESKTOP_LOCAL_GRANT_SUBJECT);
      assert.deepStrictEqual(spent.scopes, [AuthEnvironmentMaintainScope]);
    }),
  );

  it.effect("a new grant revokes the one before and removes its file", () =>
    Effect.gen(function* () {
      const grants = yield* FwaiDesktopLocalGrant.FwaiDesktopLocalGrants;
      const pairing = yield* PairingGrantStore.PairingGrantStore;
      const fileSystem = yield* FileSystem.FileSystem;

      const first = yield* grants.issue("desktop-key");
      const firstCode = yield* fileSystem.readFileString(first.path);
      yield* grants.issue("desktop-key");

      assert.isFalse(yield* fileSystem.exists(first.path));
      const stale = yield* Effect.flip(
        pairing.consume(firstCode, { proofKeyThumbprint: "desktop-key" }),
      );
      assert.notStrictEqual(stale._tag, undefined);
    }),
  );
});

const layerAuth = FwaiDesktopLocalGrant.layer.pipe(
  Layer.provideMerge(EnvironmentAuth.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-desktop-grant-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layerAuth)("local grant sessions", (it) => {
  it.effect("a desktop that links again replaces its earlier session", () =>
    Effect.gen(function* () {
      const grants = yield* FwaiDesktopLocalGrant.FwaiDesktopLocalGrants;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const fileSystem = yield* FileSystem.FileSystem;
      const signIn = Effect.gen(function* () {
        const grant = yield* grants.issue("desktop-key");
        const code = yield* fileSystem.readFileString(grant.path);
        return yield* auth.exchangeBootstrapCredentialForAccessToken(
          code,
          undefined,
          { deviceType: "desktop" },
          { proofKeyThumbprint: "desktop-key" },
        );
      });

      yield* signIn;
      yield* signIn;
      const local = (yield* auth.listSessions()).filter(
        (session) => session.subject === DESKTOP_LOCAL_GRANT_SUBJECT,
      );
      assert.strictEqual(local.length, 1);
    }),
  );
});

const requestFrom = (address: string, headers: Record<string, string> = {}) =>
  HttpServerRequest.fromWeb(
    new Request("http://127.0.0.1:3773/api/fwai/desktop-calls/local-grant", {
      method: "POST",
      headers,
    }),
  ).modify({ remoteAddress: Option.some(address), peerAddress: Option.some(address) });

it("serves only direct connections from this computer", () => {
  assert.isTrue(isDirectLoopbackRequest(requestFrom("127.0.0.1")));
  assert.isTrue(isDirectLoopbackRequest(requestFrom("::1")));
  assert.isTrue(isDirectLoopbackRequest(requestFrom("::ffff:127.0.0.1")));
  assert.isFalse(isDirectLoopbackRequest(requestFrom("192.168.1.20")));
  assert.isFalse(isDirectLoopbackRequest(requestFrom("100.101.102.103")));
  // A tunnel or reverse proxy on this computer connects from loopback for someone elsewhere.
  assert.isFalse(
    isDirectLoopbackRequest(requestFrom("127.0.0.1", { "x-forwarded-for": "203.0.113.9" })),
  );
});

it("serves the desktop's main process, not a web page", () => {
  const json = { "content-type": "application/json" };
  assert.isTrue(isDesktopProcessRequest(requestFrom("127.0.0.1", json)));
  assert.isTrue(
    isDesktopProcessRequest(
      requestFrom("127.0.0.1", { "content-type": "application/json; charset=utf-8" }),
    ),
  );
  // A page's cross-origin POST, simple or preflighted, carries its Origin.
  assert.isFalse(
    isDesktopProcessRequest(requestFrom("127.0.0.1", { ...json, origin: "https://example.com" })),
  );
  assert.isFalse(
    isDesktopProcessRequest(requestFrom("127.0.0.1", { "content-type": "text/plain" })),
  );
  assert.isFalse(isDesktopProcessRequest(requestFrom("127.0.0.1")));
});
