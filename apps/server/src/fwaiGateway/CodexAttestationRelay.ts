// oxlint-disable effecttsgo/node-builtin-import -- a loopback HTTP listener and undici's raw streaming.
// fwai: Codex fixes a provider's headers when it loads a thread, so its requests to an fwai
// gateway go through this listener, which signs each one (llm_gateway#760). It has its own port on
// 127.0.0.1: the server's own routes are reachable through tunnels, compressed and size-limited.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import type * as Undici from "undici";

import { FWAI_ATTESTATION_HEADER } from "@t3tools/shared/fwaiGateway";
import { cnEdgeUrl } from "@t3tools/shared/fwaiCnEdge";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { installedCnEdgeRoute } from "../fwai/cnEdgeFetch.ts";
import { loadUndici, makeHttp1Dispatcher } from "../outboundHttp.ts";
import * as FwaiAttestation from "./FwaiAttestation.ts";

/** Named so that Codex's protocol log redacts it. */
const RELAY_SECRET_HEADER = "X-FWAI-Relay-Secret";

/** One header serves the requests of a minute; a replaced key stops signing within it. */
const TOKEN_REUSE_MS = 60_000;
/** How long a gateway that could not be reached from here is left to Codex's own connection. */
const UNREACHABLE_MS = 60_000;
const REACH_TIMEOUT_MS = 3_000;
/** Longer than an HTTP client keeps an idle connection, so it never reuses one closed here. */
const KEEP_ALIVE_MS = 120_000;

const NOT_FORWARDED = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
  FWAI_ATTESTATION_HEADER.toLowerCase(),
  RELAY_SECRET_HEADER.toLowerCase(),
]);

const forwardable = (headers: NodeHttp.IncomingHttpHeaders) => {
  // `Connection` names more hop-by-hop headers.
  const named = new Set(
    [headers.connection ?? []].flat().flatMap((value) =>
      value
        .toLowerCase()
        .split(",")
        .map((name) => name.trim()),
    ),
  );
  return Object.fromEntries(
    Object.entries(headers).filter(
      (entry): entry is [string, string | string[]] =>
        entry[1] !== undefined && !NOT_FORWARDED.has(entry[0]) && !named.has(entry[0]),
    ),
  );
};

/** The proxy Codex itself would use for `origin`, from its own environment. */
const proxyFor = (origin: string, environment: NodeJS.ProcessEnv) => {
  const pick = (...names: ReadonlyArray<string>) =>
    names.map((name) => environment[name]).find((value) => value) ?? "";
  const all = pick("ALL_PROXY", "all_proxy");
  return {
    url: origin.startsWith("https:")
      ? pick("HTTPS_PROXY", "https_proxy") || all
      : pick("HTTP_PROXY", "http_proxy") || all,
    // As reqwest: a set `NO_PROXY`, even an empty one, hides `no_proxy`.
    except: environment.NO_PROXY ?? environment.no_proxy ?? "",
  };
};

interface Target {
  readonly key: string;
  readonly origin: string;
  readonly undici: typeof Undici;
  readonly dispatcher: Undici.Dispatcher;
  /** Ours to close; the China edge's dispatcher is shared. */
  readonly owned: boolean;
  /** Undefined until tried; a time is when it last could not be reached. */
  reached?: true | number | undefined;
}

export interface CodexRelayRoute {
  /** Replaces the provider's `base_url`. */
  readonly baseUrl: string;
  readonly headers: Readonly<Record<string, string>>;
}

export class CodexAttestationRelay extends Context.Service<
  CodexAttestationRelay,
  {
    /**
     * Where a provider at `gatewayBaseUrl` (an fwai gateway) sends instead. None when this process
     * has no port or cannot reach the gateway the way Codex, run with `environment`, may still do.
     */
    readonly route: (
      gatewayBaseUrl: string,
      environment: NodeJS.ProcessEnv,
    ) => Effect.Effect<Option.Option<CodexRelayRoute>>;
  }
>()("t3/fwaiGateway/CodexAttestationRelay") {}

const make = Effect.gen(function* () {
  const attestation = yield* FwaiAttestation.FwaiAttestation;
  const scope = yield* Effect.scope;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const secret = NodeCrypto.randomBytes(32).toString("base64url");
  // Requests name a target by its index here, never by address.
  const targets: Array<Target> = [];
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const { dispatcher, owned } of targets) if (owned) void dispatcher.destroy();
    }),
  );

  let signed: Option.Option<FwaiAttestation.FwaiAttestationToken & { readonly atMs: number }> =
    Option.none();
  const currentToken = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const reusable = Option.filter(
      signed,
      ({ atMs, expiresAtMs }) =>
        now >= atMs && now - atMs < TOKEN_REUSE_MS && now + TOKEN_REUSE_MS < expiresAtMs,
    );
    if (Option.isSome(reusable)) return reusable.value.token;
    signed = Option.map(yield* attestation.sign({}), (token) => ({ ...token, atMs: now }));
    return Option.getOrNull(Option.map(signed, ({ token }) => token));
  });

  const knowsSecret = (request: NodeHttp.IncomingMessage) => {
    const given = request.headers[RELAY_SECRET_HEADER.toLowerCase()];
    if (typeof given !== "string") return false;
    const [a, b] = [Buffer.from(given), Buffer.from(secret)];
    return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
  };

  const refuse = (response: NodeHttp.ServerResponse, status: number, message: string) => {
    if (response.headersSent) return void response.destroy();
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message, type: "fwai_relay_error" } }));
  };

  const relay = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    if (request.headers.origin !== undefined || !knowsSecret(request)) {
      return refuse(response, 403, "Only Codex sessions started by fwai may use this address.");
    }
    const path = /^\/(\d+)(\/v1\/.*)$/su.exec(request.url ?? "");
    const target = path === null ? undefined : targets[Number(path[1])];
    if (path === null || target === undefined) return refuse(response, 404, "Not found.");
    const { origin } = target;
    const url = new URL(path[2]!, origin);
    // `//host` and `..` would leave the gateway's API.
    if (url.origin !== origin || !url.pathname.startsWith("/v1/")) {
      return refuse(response, 404, "Not found.");
    }
    const cancelled = new AbortController();
    // undici destroys a body it stops reading; `request` itself must survive to be drained.
    const body = new NodeStream.PassThrough();
    body.on("error", () => undefined);
    response.once("close", () => cancelled.abort());
    let answered = false;
    try {
      const token = await runPromise(currentToken);
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const upstream = await target.undici.request(url, {
        method: (request.method ?? "GET") as "POST",
        headers: {
          ...forwardable(request.headers),
          ...(token === null ? {} : { [FWAI_ATTESTATION_HEADER]: token }),
        },
        body: hasBody ? request.pipe(body) : null,
        dispatcher: target.dispatcher,
        signal: cancelled.signal,
        // A model may think for minutes before a byte arrives; Codex has its own idle timeout.
        headersTimeout: 0,
        bodyTimeout: 0,
      });
      answered = true;
      response.writeHead(upstream.statusCode, forwardable(upstream.headers));
      response.flushHeaders();
      await NodeStream.promises.pipeline(upstream.body, response);
    } catch {
      if (!cancelled.signal.aborted) {
        // A dropped keep-alive socket or an early answer also ends here: the next thread probes.
        if (!answered && target.reached === true) target.reached = undefined;
        refuse(response, 502, "The fwai gateway could not be reached.");
      }
      cancelled.abort();
    } finally {
      // A gateway may answer before it read the whole body; read the rest so the socket is free.
      if (!request.complete) request.unpipe(body).resume();
    }
  };

  const targetFor = (origin: string, environment: NodeJS.ProcessEnv): Target | null => {
    const proxy = proxyFor(origin, environment);
    // Only Codex speaks SOCKS.
    if (proxy.url !== "" && !/^https?:\/\//iu.test(proxy.url)) return null;
    const key = JSON.stringify([origin, proxy.url, proxy.url === "" ? "" : proxy.except]);
    const known = targets.find((target) => target.key === key);
    if (known !== undefined) return known;
    const edge =
      proxy.url !== "" || cnEdgeUrl(`${origin}/`) === null ? null : installedCnEdgeRoute();
    const undici = edge?.undici ?? loadUndici();
    let dispatcher: Undici.Dispatcher;
    try {
      dispatcher =
        edge?.dispatcher ??
        // Not this process's own proxy: Codex's environment has none.
        (proxy.url === ""
          ? new undici.Agent({ allowH2: false })
          : makeHttp1Dispatcher(
              undici,
              {},
              { httpProxy: proxy.url, httpsProxy: proxy.url, noProxy: proxy.except },
            ));
    } catch {
      // A proxy URL undici cannot parse, such as `http://`.
      return null;
    }
    const target: Target = { key, origin, undici, dispatcher, owned: edge === null };
    targets.push(target);
    return target;
  };

  /** Any HTTP answer will do; a network that needs the OS's proxy gives none. */
  const reaches = Effect.fnUntraced(function* (target: Target) {
    const now = yield* Clock.currentTimeMillis;
    if (target.reached === true) return true;
    if (target.reached !== undefined && now - target.reached < UNREACHABLE_MS) return false;
    const ask = async (signal: AbortSignal) => {
      const answer = await target.undici.request(`${target.origin}/healthz`, {
        dispatcher: target.dispatcher,
        signal,
      });
      await answer.body.dump();
      return true;
    };
    const answered = yield* Effect.promise((signal) => ask(signal).catch(() => false)).pipe(
      Effect.timeoutOption(REACH_TIMEOUT_MS),
      Effect.map(Option.getOrElse(() => false)),
    );
    target.reached = answered ? true : now;
    return target.reached === true;
  });

  const listen = Effect.acquireRelease(
    Effect.callback<Option.Option<{ readonly server: NodeHttp.Server; readonly port: number }>>(
      (resume) => {
        const server = NodeHttp.createServer(
          { requestTimeout: 0, keepAliveTimeout: KEEP_ALIVE_MS },
          (request, response) => void relay(request, response),
        );
        server.once("error", () => resume(Effect.succeedNone));
        server.listen(0, "127.0.0.1", () => {
          server.on("error", () => undefined);
          resume(
            Effect.succeedSome({ server, port: (server.address() as NodeNet.AddressInfo).port }),
          );
        });
      },
    ),
    Option.match({
      onNone: () => Effect.void,
      onSome: ({ server }) =>
        Effect.sync(() => {
          server.close();
          server.closeAllConnections();
        }),
    }),
  ).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.tap((listening) =>
      Option.isNone(listening)
        ? Effect.logWarning("fwai attestation: no loopback port; Codex keeps a fixed header")
        : Effect.void,
    ),
  );
  // Opened by the first Codex thread bound for a gateway.
  const listening = yield* Effect.cached(listen);

  const route = Effect.fn("CodexAttestationRelay.route")(function* (
    gatewayBaseUrl: string,
    environment: NodeJS.ProcessEnv,
  ) {
    if (!URL.canParse(gatewayBaseUrl)) return Option.none<CodexRelayRoute>();
    const url = new URL(gatewayBaseUrl);
    if (!`${url.pathname}/`.startsWith("/v1/")) return Option.none<CodexRelayRoute>();
    const target = targetFor(url.origin, environment);
    if (target === null || !(yield* reaches(target))) return Option.none<CodexRelayRoute>();
    const server = yield* listening;
    return Option.map(server, ({ port }): CodexRelayRoute => ({
      baseUrl: `http://127.0.0.1:${port}/${targets.indexOf(target)}${url.pathname}`,
      headers: { [RELAY_SECRET_HEADER]: secret },
    }));
  });

  return CodexAttestationRelay.of({ route });
});

export const layer = Layer.effect(CodexAttestationRelay, make);

/**
 * Lets Codex reach the relay when a proxy would take its loopback requests: one named in the
 * environment, or macOS's own, which Codex reads without its exceptions. On Windows a `NO_PROXY`
 * replaces the system's exceptions, which cover loopback, so it is only added to a named proxy.
 */
export const withLoopbackDirect = (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const named = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].some(
    (name) => environment[name],
  );
  if (!named && platform === "win32") return environment;
  const current = environment.NO_PROXY ?? environment.no_proxy ?? "";
  if (current.split(",").some((host) => ["*", "127.0.0.1"].includes(host.trim()))) {
    return environment;
  }
  const value = current.length > 0 ? `${current},127.0.0.1` : "127.0.0.1";
  return { ...environment, NO_PROXY: value, no_proxy: value };
};
