// Imported by index.ts before anything captures `fetch` or `WebSocket`.
import {
  installCnEdge,
  installedCnEdgeRoute,
  withCnEdgeWebSocket,
} from "@t3tools/client-runtime/fwai/cn-edge";
import { cnEdgeEnabled } from "@t3tools/shared/fwaiCnEdge";
import Constants from "expo-constants";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

const extra = Constants.expoConfig?.extra as
  | { readonly fwai?: { readonly cnEdge?: unknown } }
  | undefined;
const setting = extra?.fwai?.cnEdge;

installCnEdge({ enabled: cnEdgeEnabled(typeof setting === "string" ? setting : undefined) });

/** iOS sockets come from a native module, not the global `WebSocket` that `installCnEdge` wraps. */
export const withCnEdgeWebSocketLayer = (
  layer: Layer.Layer<Socket.WebSocketConstructor>,
): Layer.Layer<Socket.WebSocketConstructor> =>
  Layer.effect(
    Socket.WebSocketConstructor,
    Effect.gen(function* () {
      const make = yield* Socket.WebSocketConstructor;
      return (url: string, options?: Socket.WebSocketConstructorOptions) => {
        const route = installedCnEdgeRoute();
        return route === null ? make(url, options) : withCnEdgeWebSocket(route, make)(url, options);
      };
    }),
  ).pipe(Layer.provide(layer));
