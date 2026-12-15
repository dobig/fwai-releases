// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-console -- Wraps the global fetch every HttpClient sends through, before the CLI's Effect runtime exists.
// The server's requests to the relay and to T3 Connect environments connect through the China
// edge. Only the address changes: URL, Host and TLS name stay those of the tunnel host,
// and the edge passes TLS through by SNI.
import * as NodeDns from "node:dns";
import type * as NodeNet from "node:net";

import {
  CN_EDGE_CONNECT_TIMEOUT_MS,
  CN_EDGE_HOST,
  CnEdgeHealth,
  cnEdgeEnabled,
  cnEdgeHostname,
  cnEdgeUrl,
} from "@t3tools/shared/fwaiCnEdge";
import type * as Undici from "undici";

import { loadUndici, makeHttp1Dispatcher } from "../outboundHttp.ts";

/**
 * Connects whitelisted hosts to the edge's address. A connection the edge fails (refused, TLS,
 * no connection within `CN_EDGE_CONNECT_TIMEOUT_MS`) is made again directly, and new connections
 * stay direct until `CN_EDGE_RETRY_AFTER_MS` passes.
 */
export function makeCnEdgeConnector(options: {
  readonly buildConnector: typeof Undici.buildConnector;
  readonly health: CnEdgeHealth;
  readonly lookup?: NodeNet.LookupFunction;
}): Undici.buildConnector.connector {
  const lookup = options.lookup ?? NodeDns.lookup;
  const direct = options.buildConnector({});
  // undici hands these options to `tls.connect`, whose `lookup` its types leave out.
  const edgeOptions: Undici.buildConnector.BuildOptions & {
    readonly lookup: NodeNet.LookupFunction;
  } = {
    timeout: CN_EDGE_CONNECT_TIMEOUT_MS,
    lookup: (_hostname, lookupOptions, callback) => lookup(CN_EDGE_HOST, lookupOptions, callback),
  };
  const viaEdge = options.buildConnector(edgeOptions);
  return (connectOptions, callback) => {
    if (
      connectOptions.protocol !== "https:" ||
      cnEdgeHostname(connectOptions.hostname) === null ||
      options.health.state === "direct"
    ) {
      direct(connectOptions, callback);
      return;
    }
    viaEdge(connectOptions, (error, socket) => {
      if (error === null) {
        options.health.succeeded();
        callback(null, socket);
        return;
      }
      options.health.failed(error);
      direct(connectOptions, callback);
    });
  };
}

const isEnvProxy = (undici: typeof Undici) =>
  undici.getGlobalDispatcher().constructor.name === "EnvHttpProxyAgent";

/**
 * Sends whitelisted requests of the global fetch through undici with the edge connector; Node's
 * built-in fetch rejects a dispatcher from another undici version. With an env proxy
 * (--use-env-proxy / NODE_USE_ENV_PROXY) the proxy keeps choosing the route. `T3CODE_FWAI_CN_EDGE=off` leaves fetch alone.
 */
export function installCnEdgeFetch(env: Readonly<Record<string, string | undefined>>): void {
  if (!cnEdgeEnabled(env.T3CODE_FWAI_CN_EDGE)) return;
  const platformFetch = globalThis.fetch;
  let edgeFetch: typeof globalThis.fetch | null | undefined;
  const loadEdgeFetch = () => {
    const undici = loadUndici();
    if (isEnvProxy(undici)) return null;
    const health = new CnEdgeHealth({
      log: (cause) =>
        console.warn("China edge unreachable; connecting directly", {
          cause: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    // No proxy here (see above), so this is a plain HTTP/1.1 agent.
    const dispatcher = makeHttp1Dispatcher(
      undici,
      { connect: makeCnEdgeConnector({ buildConnector: undici.buildConnector, health }) },
      undefined,
    );
    return ((input, init) =>
      undici.fetch(
        input as Undici.RequestInfo,
        { ...init, dispatcher } as Undici.RequestInit,
      )) as typeof globalThis.fetch;
  };
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : null;
    if (url === null || cnEdgeUrl(url) === null) return platformFetch(input, init);
    edgeFetch ??= loadEdgeFetch();
    return (edgeFetch ?? platformFetch)(input, init);
  };
}
