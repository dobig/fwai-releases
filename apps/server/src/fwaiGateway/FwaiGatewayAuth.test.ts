import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import * as FwaiGatewayAuth from "./FwaiGatewayAuth.ts";

const SECRET = "fwai-gateway-routing-token";

/** Server settings that remember `fwaiGatewayEnabled` and every write to it. */
const settingsStub = (initialEnabled: boolean) => {
  let current: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, fwaiGatewayEnabled: initialEnabled };
  const writes: boolean[] = [];
  const layer = Layer.mock(Settings.ServerSettingsService)({
    ready: Effect.void,
    getSettings: Effect.sync(() => current),
    updateSettings: (patch) =>
      Effect.sync(() => {
        if (patch.fwaiGatewayEnabled !== undefined) writes.push(patch.fwaiGatewayEnabled);
        current = { ...current, ...patch } as ServerSettings;
        return current;
      }),
  });
  return { layer, writes, enabled: () => current.fwaiGatewayEnabled };
};

const storeToken = (expiresAtEpochMs: number | null, gatewayUrl = "https://api.fwaii.com") =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set(
      SECRET,
      new TextEncoder().encode(
        JSON.stringify({
          gatewayUrl,
          accessToken: "old-access",
          refreshToken: "single-use-refresh",
          expiresAtEpochMs,
          username: "zr",
        }),
      ),
    );
  });

const readSecret = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return yield* secrets.get(SECRET);
});

const harness = (respond: (refreshToken: string) => Response) => {
  const refreshTokens: string[] = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      assert.equal(request.url, "https://api.fwaii.com/oauth/token");
      if (request.body._tag !== "Uint8Array") throw new Error("Missing refresh body");
      const body = JSON.parse(new TextDecoder().decode(request.body.body));
      refreshTokens.push(body.refresh_token);
      return HttpClientResponse.fromWeb(request, respond(body.refresh_token));
    }),
  );
  const layer = FwaiGatewayAuth.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(settingsStub(false).layer),
  );
  return { refreshTokens, layer };
};

const provideStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "fwai-gateway-auth-test-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
      ),
    ),
  );

it.effect("refreshes a token close to expiry and keeps the rotated refresh token", () =>
  provideStore(
    Effect.gen(function* () {
      yield* storeToken(60_000);
      const h = harness(() =>
        Response.json({
          token_type: "Bearer",
          access_token: "new-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
        }),
      );
      const auth = yield* Effect.service(FwaiGatewayAuth.FwaiGatewayAuth).pipe(
        Effect.provide(h.layer),
      );
      assert.equal(yield* auth.accessToken, "new-access");
      // A second read uses the stored token instead of spending the refresh token again.
      assert.equal(yield* auth.accessToken, "new-access");
      assert.deepEqual(h.refreshTokens, ["single-use-refresh"]);
    }),
  ),
);

it.effect("moves a non-expiring session stored under the old gateway domain", () =>
  provideStore(
    Effect.gen(function* () {
      yield* storeToken(null, "https://api.fwai.space");
      const h = harness(() => new Response(null, { status: 500 }));
      const auth = yield* Effect.service(FwaiGatewayAuth.FwaiGatewayAuth).pipe(
        Effect.provide(h.layer),
      );
      assert.equal(yield* auth.accessToken, "old-access");
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const stored = yield* secrets.get(SECRET);
      assert.equal(
        JSON.parse(new TextDecoder().decode(stored.pipe(Option.getOrThrow))).gatewayUrl,
        "https://api.fwaii.com",
      );
      assert.deepEqual(h.refreshTokens, []);
    }),
  ),
);

it.effect("connects as the fwai_environment client, not the account client", () =>
  provideStore(
    Effect.gen(function* () {
      const clientIds: Array<[string, unknown]> = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          const body =
            request.body._tag === "Uint8Array"
              ? JSON.parse(new TextDecoder().decode(request.body.body))
              : {};
          clientIds.push([path, body.client_id]);
          const reply =
            path === "/oauth/device/code"
              ? Response.json({
                  device_code: "device-1",
                  user_code: "ABCD-EFGH",
                  verification_uri: "https://api.fwaii.com/device",
                  expires_in: 600,
                  interval: 1,
                })
              : path === "/oauth/token"
                ? Response.json({
                    token_type: "Bearer",
                    access_token: "env-access",
                    refresh_token: "env-refresh",
                    expires_in: 3600,
                  })
                : new Response(null, { status: 500 });
          return HttpClientResponse.fromWeb(request, reply);
        }),
      );
      const layer = FwaiGatewayAuth.layer.pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        Layer.provide(settingsStub(false).layer),
      );
      // The pending sign-in lives in the layer's scope, so the whole flow runs inside it.
      yield* Effect.gen(function* () {
        const auth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
        assert.deepEqual(yield* auth.connect, { userCode: "ABCD-EFGH" });
        yield* TestClock.adjust("1 second");
        yield* auth.state.pipe(
          Stream.filter((state) => state.status === "connected"),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.equal(yield* auth.accessToken, "env-access");
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        clientIds.filter(([path]) => path.startsWith("/oauth/")),
        [
          ["/oauth/device/code", "fwai_environment"],
          ["/oauth/token", "fwai_environment"],
        ],
      );
    }),
  ),
);

it.effect("ends the session when the gateway revokes the refresh token", () =>
  provideStore(
    Effect.gen(function* () {
      yield* storeToken(0);
      const h = harness(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
      const auth = yield* Effect.service(FwaiGatewayAuth.FwaiGatewayAuth).pipe(
        Effect.provide(h.layer),
      );
      const failure = yield* Effect.flip(auth.accessToken);
      assert.equal(failure.reason, "refresh-failed");
      const state = yield* auth.state.pipe(Stream.take(1), Stream.runHead);
      assert.deepEqual(state._tag === "Some" ? state.value.status : undefined, "error");
      const again = yield* Effect.flip(auth.accessToken);
      assert.equal(again.reason, "signed-out");
    }),
  ),
);

it.effect("refreshes once after a 401 and hands later callers the rotated token", () =>
  provideStore(
    Effect.gen(function* () {
      // Never expires (TTL 0), so only a 401 makes it refresh.
      yield* storeToken(null);
      const h = harness(() =>
        Response.json({
          token_type: "Bearer",
          access_token: "new-access",
          refresh_token: "rotated-refresh",
          expires_in: 0,
        }),
      );
      const auth = yield* Effect.service(FwaiGatewayAuth.FwaiGatewayAuth).pipe(
        Effect.provide(h.layer),
      );
      assert.equal(yield* auth.accessToken, "old-access");
      assert.equal(yield* auth.refreshAfterUnauthorized("old-access"), "new-access");
      // A second caller that also saw the old token gets the new one without refreshing again.
      assert.equal(yield* auth.refreshAfterUnauthorized("old-access"), "new-access");
      assert.equal(yield* auth.accessToken, "new-access");
      assert.deepEqual(h.refreshTokens, ["single-use-refresh"]);
    }),
  ),
);

const deviceFlowHttp = (tokenReply: () => Response) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const path = new URL(request.url).pathname;
      const reply =
        path === "/oauth/device/code"
          ? Response.json({
              device_code: "device-1",
              user_code: "ABCD-EFGH",
              verification_uri: "https://api.fwai.space/device",
              expires_in: 3,
              interval: 1,
            })
          : path === "/oauth/token"
            ? tokenReply()
            : new Response(null, { status: 500 });
      return HttpClientResponse.fromWeb(request, reply);
    }),
  );

const untilStatus = (auth: FwaiGatewayAuth.FwaiGatewayAuth["Service"], status: string) =>
  auth.state.pipe(
    Stream.filter((state) => state.status === status),
    Stream.take(1),
    Stream.runHead,
  );

it.effect("turns routing on only once the device sign-in has produced a token", () =>
  provideStore(
    Effect.gen(function* () {
      const settings = settingsStub(false);
      const layer = FwaiGatewayAuth.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            deviceFlowHttp(() =>
              Response.json({
                token_type: "Bearer",
                access_token: "env-access",
                refresh_token: "env-refresh",
                expires_in: 3600,
              }),
            ),
          ),
        ),
        Layer.provide(settings.layer),
      );
      yield* Effect.gen(function* () {
        const auth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
        yield* auth.connect;
        assert.isFalse(settings.enabled());
        yield* TestClock.adjust("1 second");
        yield* untilStatus(auth, "connected");
        assert.isTrue(settings.enabled());
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("turns routing off and says why when the device sign-in expires", () =>
  provideStore(
    Effect.gen(function* () {
      // As left by a client that turned routing on before the sign-in finished.
      const settings = settingsStub(true);
      const layer = FwaiGatewayAuth.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            deviceFlowHttp(() =>
              Response.json({ error: "authorization_pending" }, { status: 400 }),
            ),
          ),
        ),
        Layer.provide(settings.layer),
      );
      yield* Effect.gen(function* () {
        const auth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
        yield* auth.connect;
        yield* TestClock.adjust("5 seconds");
        const state = yield* untilStatus(auth, "error");
        assert.isTrue(
          state._tag === "Some" &&
            state.value.status === "error" &&
            state.value.message.includes("expired"),
        );
        assert.isFalse(settings.enabled());
        assert.equal(Option.isSome(yield* readSecret), false);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("at startup, turns routing off when there is no session to route with", () =>
  provideStore(
    Effect.gen(function* () {
      const settings = settingsStub(true);
      const layer = FwaiGatewayAuth.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            deviceFlowHttp(() => Response.error()),
          ),
        ),
        Layer.provide(settings.layer),
      );
      yield* Effect.gen(function* () {
        const auth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
        const state = yield* untilStatus(auth, "error");
        assert.equal(state._tag, "Some");
        assert.isFalse(settings.enabled());
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("at startup, keeps routing on while a session is stored", () =>
  provideStore(
    Effect.gen(function* () {
      yield* storeToken(null);
      const settings = settingsStub(true);
      const layer = FwaiGatewayAuth.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            deviceFlowHttp(() => Response.error()),
          ),
        ),
        Layer.provide(settings.layer),
      );
      yield* Effect.gen(function* () {
        const auth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
        yield* Effect.yieldNow;
        const state = yield* auth.state.pipe(Stream.take(1), Stream.runHead);
        assert.equal(state._tag === "Some" ? state.value.status : undefined, "connected");
        assert.deepEqual(settings.writes, []);
      }).pipe(Effect.provide(layer));
    }),
  ),
);
