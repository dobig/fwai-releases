import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ManagedRelay from "./managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";

function layerCountingRelay(requests: Array<string>) {
  const fetchFn = ((input) => {
    requests.push(String(input));
    return Promise.resolve(Response.json({ available: true, link: null }));
  }) satisfies typeof globalThis.fetch;
  return ManagedRelay.layer({ relayUrl: "https://relay.example.test", clientId: "t3-web" }).pipe(
    Layer.provide(
      Layer.succeed(
        ManagedRelay.ManagedRelayDpopSigner,
        ManagedRelay.ManagedRelayDpopSigner.of({
          thumbprint: Effect.succeed("client-thumbprint"),
          createProof: () => Effect.succeed("proof"),
        }),
      ),
    ),
    Layer.provide(RpcHttp.layerRemoteHttpClient(fetchFn)),
  );
}

describe("T3 Chat linking in fwai", () => {
  it.effect("reports T3 Chat unavailable without asking the relay", () => {
    const requests: Array<string> = [];
    return Effect.gen(function* () {
      const relay = yield* ManagedRelay.ManagedRelayClient;
      const link = yield* relay.getT3ChatLink({ clerkToken: "account-token" });
      expect(link).toEqual({ available: false, link: null });
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(layerCountingRelay(requests)));
  });

  it.effect("refuses to start or remove a T3 Chat link without a request", () => {
    const requests: Array<string> = [];
    return Effect.gen(function* () {
      const relay = yield* ManagedRelay.ManagedRelayClient;
      const start = yield* Effect.flip(relay.createT3ChatLinkRequest({ clerkToken: "t" }));
      const unlink = yield* Effect.flip(relay.unlinkT3Chat({ clerkToken: "t" }));
      expect(start).toMatchObject({
        _tag: "ManagedRelayRequestFailedError",
        action: "start T3 Chat linking",
      });
      expect(unlink).toMatchObject({
        _tag: "ManagedRelayRequestFailedError",
        action: "unlink T3 Chat account",
      });
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(layerCountingRelay(requests)));
  });
});
