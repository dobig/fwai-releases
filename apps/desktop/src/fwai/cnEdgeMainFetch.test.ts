import { makeCnEdgeFetch, makeCnEdgeRoute } from "@t3tools/client-runtime/fwai/cn-edge";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { withCnEdgeHttpClient } from "./cnEdgeMainFetch.ts";

/** A platform fetch that records where requests went; the edge answers or refuses. */
const recordingFetch = (edgeDown: boolean) => {
  const urls: Array<string> = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    if (edgeDown && new URL(url).hostname.endsWith(".cn.fwaii.com")) {
      throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify({ state: "none" }), {
      status: 200,
      headers: { "content-type": "application/json", "cf-ray": "x" },
    });
  }) as typeof globalThis.fetch;
  return { urls, fetch };
};

/** What the proxy's usual client (undici in the app) would send: never reached for the edge. */
const usualClient = (seen: Array<string>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        seen.push(request.url);
        return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
      }),
    ),
  );

const get = (url: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.execute(HttpClientRequest.get(url)));

describe("withCnEdgeHttpClient", () => {
  it.effect("sends the provisioning host through the edge and other hosts as before", () =>
    Effect.gen(function* () {
      const platform = recordingFetch(false);
      const edge = makeCnEdgeFetch(platform.fetch, makeCnEdgeRoute({ fetch: platform.fetch }));
      const seen: Array<string> = [];
      const cloud = "https://cloud-staging.fwaii-tunnel.com/v1/cloud-environment";
      yield* withCnEdgeHttpClient(cloud, get(cloud), { enabled: true, fetch: edge }).pipe(
        Effect.provide(usualClient(seen)),
      );
      const gateway = "https://api.fwai.space/v1/auth/introspect";
      yield* withCnEdgeHttpClient(gateway, get(gateway), { enabled: true, fetch: edge }).pipe(
        Effect.provide(usualClient(seen)),
      );
      assert.include(platform.urls, "https://cloud-staging.cn.fwaii.com/v1/cloud-environment");
      assert.notInclude(platform.urls, cloud);
      assert.deepStrictEqual(seen, [gateway]);
    }).pipe(Effect.provide(usualClient([]))),
  );

  it.effect("falls back to the direct host when the edge does not answer", () =>
    Effect.gen(function* () {
      const platform = recordingFetch(true);
      const edge = makeCnEdgeFetch(
        platform.fetch,
        makeCnEdgeRoute({ fetch: platform.fetch, log: () => undefined }),
      );
      const cloud = "https://cloud-staging.fwaii-tunnel.com/v1/cloud-environment";
      const response = yield* withCnEdgeHttpClient(cloud, get(cloud), {
        enabled: true,
        fetch: edge,
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(platform.urls.at(-1), cloud);
    }).pipe(Effect.provide(usualClient([]))),
  );

  it.effect("leaves everything on the usual client with the edge off", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const cloud = "https://cloud-staging.fwaii-tunnel.com/v1/cloud-environment";
      yield* withCnEdgeHttpClient(cloud, get(cloud), { enabled: false }).pipe(
        Effect.provide(usualClient(seen)),
      );
      assert.deepStrictEqual(seen, [cloud]);
    }),
  );
});
