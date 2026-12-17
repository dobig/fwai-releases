// fwai: WebSockets from this server to tunnel hosts (the desktop's link to its cloud environment
// and the cloud sync agent socket) through the China edge, on the connector and health fetch uses
// (cnEdgeFetch.ts): an edge that does not connect falls back to a direct connection.
import type * as NodeNet from "node:net";

import { cnEdgeUrl } from "@t3tools/shared/fwaiCnEdge";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { type CnEdgeRouteNode, installedCnEdgeRoute } from "./cnEdgeFetch.ts";

type Route = () => CnEdgeRouteNode | null;

const routeFor = (url: string, route: Route) => (cnEdgeUrl(url) === null ? null : route());

const socketInit = (
  options: Parameters<Socket.WebSocketConstructor["Service"]>[1],
): { protocols?: string | Array<string>; headers?: Readonly<Record<string, string>> } => {
  if (options === undefined) return {};
  if (typeof options === "string" || Array.isArray(options)) return { protocols: options };
  return {
    ...(options.protocols === undefined ? {} : { protocols: options.protocols }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
  };
};

/**
 * A whitelisted `wss:` URL opens undici's WebSocket on the edge dispatcher; anything else gets
 * Node's global WebSocket with the same init `NodeSocket.layerWebSocketConstructor` passes.
 */
export const makeCnEdgeWebSocketConstructor =
  (route: Route = installedCnEdgeRoute): Socket.WebSocketConstructor["Service"] =>
  (url, options) => {
    const init = socketInit(options);
    const edge = routeFor(url, route);
    if (edge === null) {
      return new (globalThis.WebSocket as unknown as new (
        url: string,
        init: object,
      ) => globalThis.WebSocket)(url, init);
    }
    return new edge.undici.WebSocket(url, {
      ...init,
      dispatcher: edge.dispatcher,
    }) as unknown as globalThis.WebSocket;
  };

/** `NodeSocket.layerWebSocketConstructor` with the China edge route. */
export const layerWebSocketConstructor = Layer.sync(Socket.WebSocketConstructor, () =>
  makeCnEdgeWebSocketConstructor(),
);

/** `ws` hands this to Node's request, which also takes the callback form typed here. */
type CreateConnection = typeof NodeNet.createConnection;
type CallbackConnection = (
  options: {
    readonly host?: string | null;
    readonly port?: number | string | null;
    readonly servername?: string;
  },
  callback: (error: Error | null, socket?: NodeNet.Socket) => void,
) => undefined;

/**
 * Options for a `ws` client socket to `url`: a whitelisted `wss:` URL connects through the edge
 * connector (TLS to the tunnel host, address of the edge), anything else is left to `ws`.
 */
export function cnEdgeWsOptions(
  url: string,
  route: Route = installedCnEdgeRoute,
): { readonly createConnection?: CreateConnection } {
  const edge = routeFor(url, route);
  if (edge === null) return {};
  const createConnection: CallbackConnection = (options, callback) => {
    const hostname = options.host ?? new URL(url).hostname;
    const port = String(options.port ?? 443);
    edge.connector(
      {
        hostname,
        host: `${hostname}:${port}`,
        protocol: "https:",
        port,
        servername: options.servername ?? hostname,
      },
      (error, socket) =>
        error === null ? callback(null, socket as NodeNet.Socket) : callback(error),
    );
    return undefined;
  };
  return { createConnection: createConnection as unknown as CreateConnection };
}
