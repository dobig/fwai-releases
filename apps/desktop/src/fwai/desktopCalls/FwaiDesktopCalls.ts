// fwai: the desktop app serves desktop calls (`fwai.desktop.serve`) on every server on this
// computer: the backends it launched (the primary and WSL ones) and the loopback servers the user
// connected it to (`fwai serve`, `fwai service`). Each link signs in with the main process's own
// DPoP session, so the renderer's sessions are never replaced, and a fresh one per link.
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  exchangeRemoteDpopAccessToken,
  issueRemoteDpopWebSocketTicket,
} from "@t3tools/client-runtime/authorization";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import { DpopProof } from "@t3tools/client-runtime/relay";
import {
  AuthEnvironmentMaintainScope,
  EnvironmentAuthInvalidError,
  FWAI_DESKTOP_LOCAL_GRANT_PATH,
  FWAI_DESKTOP_RPCS,
  FwaiDesktopLocalGrant,
  FwaiDesktopRpcError,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
} from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import { type DesktopNetworkServices, handleDesktopCall } from "./desktopCallHandlers.ts";
import { makeDpopKey } from "./dpopKey.ts";
import { LocalGrantFileRefused, readLocalGrantFile } from "./localGrantFile.ts";
import {
  type LinkEndpoint,
  type LocalServer,
  type OpenedLink,
  serveLocalServer,
  waitUntilReady,
} from "./localServerLink.ts";

const DesktopCallsGroup = RpcGroup.make(...FWAI_DESKTOP_RPCS);

/** What one link needs from the app: the network, files, crypto and the app's own details. */
type LinkServices =
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | Digest.Digest
  | Mac.Mac
  | DesktopEnvironment.DesktopEnvironment;

const SOCKET_OPEN_TIMEOUT = Duration.seconds(15);
// The main process can be busy for a few seconds (window creation, a large sync), and a missed
// ping drops the link; a local socket has no other reason to go quiet.
const PING_INTERVAL = Duration.seconds(10);
const PING_TIMEOUT = Duration.seconds(30);
const CLIENT_METADATA = { label: "Desktop app (agent tools)", deviceType: "desktop" } as const;

class BackendNotRunning extends Schema.TaggedError<BackendNotRunning>()("BackendNotRunning", {}) {
  override get message() {
    return "The local server is not running.";
  }
}

class LinkClosed extends Schema.TaggedError<LinkClosed>()("LinkClosed", {}) {
  override get message() {
    return "The local server closed the connection.";
  }
}

/** The server turned the desktop away; it is not asked again until the servers change. */
export class LinkRefused extends Schema.TaggedError<LinkRefused>()("LinkRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return `The server refused desktop calls: ${this.reason}.`;
  }
}

/**
 * Bumped when the servers to serve may have changed: a backend joined or left the pool, or the
 * renderer saved its connections. Desktop calls look again then, never on a timer.
 */
export class LocalServersChanged extends Context.Service<
  LocalServersChanged,
  SubscriptionRef.SubscriptionRef<number>
>()("@t3tools/desktop/fwai/desktopCalls/FwaiDesktopCalls/LocalServersChanged") {}

const layerLocalServersChanged = Layer.effect(LocalServersChanged, SubscriptionRef.make(0));

/** The backend pool, telling desktop calls when a backend joins or leaves it. */
export const observePool = <E, R>(pool: Layer.Layer<DesktopBackendPool.DesktopBackendPool, E, R>) =>
  Layer.effect(
    DesktopBackendPool.DesktopBackendPool,
    Effect.gen(function* () {
      const inner = yield* DesktopBackendPool.DesktopBackendPool;
      const changed = yield* LocalServersChanged;
      const notify = SubscriptionRef.update(changed, (version) => version + 1);
      return DesktopBackendPool.DesktopBackendPool.of({
        ...inner,
        register: Effect.fn("FwaiDesktopCalls.observePool.register")(function* (spec) {
          const instance = yield* inner.register(spec);
          yield* notify;
          return instance;
        }),
        unregister: Effect.fn("FwaiDesktopCalls.observePool.unregister")(function* (id) {
          yield* inner.unregister(id);
        }, Effect.ensuring(notify)),
      });
    }),
  ).pipe(Layer.provideMerge(pool), Layer.provide(layerLocalServersChanged));

/** The saved connections, telling desktop calls when the renderer saves them. */
export const observeCatalog = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.effect(
    DesktopConnectionCatalogStore.DesktopConnectionCatalogStore,
    Effect.gen(function* () {
      const inner = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
      const changed = yield* LocalServersChanged;
      return DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.of({
        ...inner,
        set: Effect.fn("FwaiDesktopCalls.observeCatalog.set")(function* (catalog) {
          const saved = yield* inner.set(catalog);
          yield* SubscriptionRef.update(changed, (version) => version + 1);
          return saved;
        }),
      });
    }),
  ).pipe(Layer.provideMerge(layer), Layer.provide(layerLocalServersChanged));

const endpointUrl = (httpBaseUrl: string, pathname: string) => {
  const url = new URL(httpBaseUrl);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
};

/** Dials one link with the main process's DPoP key and opens its RPC client. */
const dial = (key: DpopProof.DpopProofKey) =>
  Effect.fn("desktop.fwai.desktopCalls.dial")(function* (endpoint: LinkEndpoint) {
    const httpClient = yield* HttpClient.HttpClient;
    const ticketProof = yield* DpopProof.createProof({
      method: "POST",
      url: endpointUrl(endpoint.httpBaseUrl, "/api/auth/websocket-ticket/rpc"),
      accessToken: endpoint.accessToken,
      key,
    });
    const ticket = yield* issueRemoteDpopWebSocketTicket({
      httpBaseUrl: endpoint.httpBaseUrl,
      accessToken: endpoint.accessToken,
      dpopProof: ticketProof,
      use: "rpc",
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    const url = new URL(endpointUrl(endpoint.httpBaseUrl, "/ws"));
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // The ticket is bound to the key, so the upgrade carries a proof that names the socket URL.
    const upgradeProof = yield* DpopProof.createProof({
      method: "GET",
      url: `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}${url.pathname}`,
      accessToken: Redacted.value(ticket.ticket),
      key,
    });
    url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
    url.searchParams.set("dpop", upgradeProof);
    url.searchParams.set(
      ORCHESTRATION_PROTOCOL_QUERY_PARAM,
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    url.searchParams.set("clientSurface", "desktop");
    url.searchParams.set("clientDeviceType", "desktop");

    const opened = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: Deferred.succeed(opened, undefined).pipe(Effect.asVoid),
      onDisconnect: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
    });
    // The ticket is single use, so the socket never redials on its own; serveLocalServer does.
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket({
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
        pingInterval: PING_INTERVAL,
        pingTimeout: PING_TIMEOUT,
      }).pipe(
        Layer.provide(Socket.layerWebSocket(url.toString(), { openTimeout: SOCKET_OPEN_TIMEOUT })),
        Layer.provide(NodeSocket.layerWebSocketConstructor),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(Layer.succeed(RpcClient.ConnectionHooks, hooks)),
      ),
    );
    const client = yield* RpcClient.make(DesktopCallsGroup).pipe(Effect.provide(protocol));
    yield* Deferred.await(opened).pipe(
      Effect.raceFirst(Deferred.await(closed).pipe(Effect.andThen(new LinkClosed()))),
    );
    return {
      calls: {
        serve: client[WS_METHODS.desktopServe]({}),
        respond: (response) => client[WS_METHODS.desktopRespond](response),
      },
      closed: Deferred.await(closed),
    } satisfies OpenedLink<unknown>;
  });

const exchange = Effect.fn("desktop.fwai.desktopCalls.exchange")(function* (
  key: DpopProof.DpopProofKey,
  httpBaseUrl: string,
  credential: string,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const dpopProof = yield* DpopProof.createProof({
    method: "POST",
    url: endpointUrl(httpBaseUrl, "/oauth/token"),
    key,
  });
  const access = yield* exchangeRemoteDpopAccessToken({
    httpBaseUrl,
    credential,
    // Serving desktop calls is all this session does.
    scopes: [AuthEnvironmentMaintainScope],
    dpopProof,
    clientMetadata: CLIENT_METADATA,
  }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
  return { httpBaseUrl, accessToken: access.access_token } satisfies LinkEndpoint;
});

/** A backend this app launched, signed in with its desktop bootstrap credential. */
const bundledServer = (
  key: DpopProof.DpopProofKey,
  instance: DesktopBackendPool.DesktopBackendInstance,
) =>
  ({
    key: `backend:${instance.id}`,
    available: waitUntilReady(instance),
    authorize: Effect.gen(function* () {
      const config = yield* instance.currentConfig;
      if (Option.isNone(config)) return yield* new BackendNotRunning();
      // Secret-authenticated backends take the current window's token; the launch token may be stale.
      const secret = config.value.bootstrap.desktopBootstrapSecret;
      const credential =
        secret === undefined
          ? config.value.bootstrap.desktopBootstrapToken
          : yield* currentDesktopBootstrapToken(secret, yield* Clock.currentTimeMillis);
      if (!credential) return yield* new BackendNotRunning();
      return yield* exchange(key, config.value.httpBaseUrl.href, credential);
    }),
    refused: () => false,
  }) satisfies LocalServer<unknown, LinkServices>;

const isLinkRefused = Schema.is(LinkRefused);
const isGrantFileRefused = Schema.is(LocalGrantFileRefused);
const isAuthInvalid = Schema.is(EnvironmentAuthInvalidError);
const isDesktopRpcError = Schema.is(FwaiDesktopRpcError);

const isRefusal = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return (
    isLinkRefused(error) ||
    isGrantFileRefused(error) ||
    isAuthInvalid(error) ||
    (isDesktopRpcError(error) && error.code === "not_local")
  );
};

/**
 * A server the user connected this app to, on this computer. It signs in with a local grant:
 * the server writes a code into its own state directory, and only a process on this computer
 * that runs as the server's user can read it.
 */
const connectedServer = (
  key: DpopProof.DpopProofKey,
  httpBaseUrl: string,
  uid: number | undefined,
) =>
  ({
    key: `connected:${new URL(httpBaseUrl).origin}`,
    available: Effect.void,
    authorize: Effect.gen(function* () {
      const httpClient = yield* HttpClient.HttpClient;
      const response = yield* HttpClientRequest.post(
        endpointUrl(httpBaseUrl, FWAI_DESKTOP_LOCAL_GRANT_PATH),
      ).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          proofKeyThumbprint: yield* DpopProof.thumbprint(key.publicJwk),
        }),
        httpClient.execute,
      );
      if (response.status === 403 || response.status === 404) {
        return yield* new LinkRefused({ reason: `local grant answered ${response.status}` });
      }
      const grant = yield* HttpClientResponse.schemaBodyJson(FwaiDesktopLocalGrant)(
        yield* HttpClientResponse.filterStatusOk(response),
      );
      const credential = yield* readLocalGrantFile(grant.path, { uid });
      return yield* exchange(key, httpBaseUrl, credential);
    }),
    refused: isRefusal,
  }) satisfies LocalServer<unknown, LinkServices>;

const decodeCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(ConnectionCatalogDocument));

/** The loopback servers among the saved connections that are still in use. */
const connectedLoopbackServers = (document: ConnectionCatalogDocument) => {
  const off = new Set<string>([
    ...document.disabledEnvironmentIds,
    ...(document.removedEnvironmentIds ?? []),
  ]);
  const origins = new Set<string>();
  for (const profile of document.profiles) {
    if (profile._tag !== "BearerConnectionProfile" || off.has(profile.environmentId)) continue;
    const url = URL.canParse(profile.httpBaseUrl) ? new URL(profile.httpBaseUrl) : undefined;
    if (url !== undefined && isLocalLoopbackHost(url.hostname)) origins.add(url.origin);
  }
  return [...origins];
};

const supervise = Effect.gen(function* () {
  yield* (yield* ElectronApp.ElectronApp).whenReady.pipe(Effect.ignore);
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const catalogStore = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
  const changed = yield* LocalServersChanged;
  const followUps = yield* Effect.scope;
  const key = yield* makeDpopKey;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const links = yield* FiberMap.make<string>();
  const connect = dial(key);
  const services = yield* Effect.context<LinkServices | DesktopNetworkServices>();
  const serve = (server: LocalServer<unknown, LinkServices>) =>
    serveLocalServer({ server, connect, handle: handleDesktopCall, followUps }).pipe(
      Effect.provide(services),
    );

  const currentServers = Effect.gen(function* () {
    const servers = new Map<string, LocalServer<unknown, LinkServices>>();
    const bundledPorts = new Set<string>();
    for (const instance of yield* pool.list) {
      const server = bundledServer(key, instance);
      servers.set(server.key, server);
      const config = yield* instance.currentConfig;
      if (Option.isSome(config)) bundledPorts.add(config.value.httpBaseUrl.port);
    }
    const catalog = yield* catalogStore.get.pipe(
      Effect.flatMap((saved) =>
        Option.isNone(saved) ? Effect.succeedNone : Effect.asSome(decodeCatalog(saved.value)),
      ),
      Effect.orElseSucceed(() => Option.none<ConnectionCatalogDocument>()),
    );
    if (Option.isSome(catalog)) {
      for (const origin of connectedLoopbackServers(catalog.value)) {
        // The renderer's own backends are served above with their bootstrap credential.
        if (bundledPorts.has(new URL(origin).port)) continue;
        const server = connectedServer(key, origin, uid);
        servers.set(server.key, server);
      }
    }
    return servers;
  });

  const refresh = Effect.gen(function* () {
    const servers = yield* currentServers;
    const running = Array.from(links, ([serverKey]) => serverKey);
    for (const serverKey of running) {
      if (!servers.has(serverKey)) yield* FiberMap.remove(links, serverKey);
    }
    for (const [serverKey, server] of servers) {
      yield* FiberMap.run(links, serverKey, serve(server), { onlyIfMissing: true });
    }
  });

  yield* SubscriptionRef.changes(changed).pipe(Stream.runForEach(() => refresh));
});

/** Serves desktop calls for the app's lifetime; started with the app's layers (main.ts). */
// The app's lifecycle has no dependencies of its own; network calls relaunch through it.
export const layer = Layer.effectDiscard(Effect.forkScoped(supervise)).pipe(
  Layer.provide(Layer.merge(layerLocalServersChanged, DesktopLifecycle.layer)),
);
