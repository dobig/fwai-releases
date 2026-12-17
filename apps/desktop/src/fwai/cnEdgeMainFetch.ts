// The desktop main process proxies the renderer's cloud environment API calls; whitelisted tunnel
// hosts (the provisioning host) go through the China edge with the renderer's own edge fetch
// (client-runtime's), falling back to direct the same way.
import { makeCnEdgeFetch, makeCnEdgeRoute } from "@t3tools/client-runtime/fwai/cn-edge";
import { cnEdgeEnabled, cnEdgeUrl } from "@t3tools/shared/fwaiCnEdge";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";

declare const __T3CODE_BUILD_FWAI_CN_EDGE__: string | undefined;

const builtOn = cnEdgeEnabled(
  typeof __T3CODE_BUILD_FWAI_CN_EDGE__ === "undefined" ? undefined : __T3CODE_BUILD_FWAI_CN_EDGE__,
);

let edgeFetch: typeof globalThis.fetch | null = null;
const sharedEdgeFetch = () =>
  (edgeFetch ??= makeCnEdgeFetch(globalThis.fetch, makeCnEdgeRoute({ fetch: globalThis.fetch })));

/**
 * Runs `effect` with an HttpClient on the edge fetch when `url` is a whitelisted tunnel host and
 * the build has the edge on; otherwise with the client it already has.
 */
export const withCnEdgeHttpClient = <A, E, R>(
  url: string,
  effect: Effect.Effect<A, E, R>,
  options: { readonly enabled?: boolean; readonly fetch?: typeof globalThis.fetch } = {},
): Effect.Effect<A, E, R | HttpClient.HttpClient> => {
  if (!(options.enabled ?? builtOn) || cnEdgeUrl(url) === null) return effect;
  return effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, options.fetch ?? sharedEdgeFetch()),
  );
};
