import { describe, expect, it } from "@effect/vitest";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import { verifyDpopProof } from "./dpop.ts";
import * as CloudLink from "./fwaiCloudLink.ts";

const key = CloudLink.fwaiDpopKeyFromPrivate(CloudLink.generateFwaiDpopPrivateKey())!;
let proofs = 0;
const prove: CloudLink.FwaiDpopProver = (input) =>
  Effect.succeed(
    CloudLink.signFwaiDpopProof({ key, ...input, jti: `p-${++proofs}`, issuedAtSeconds: 1_000 }),
  );

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const fakeHttp = (answer: (request: Seen) => { status: number; body?: unknown }) => {
  const seen: Array<Seen> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const recorded = { method: request.method, url: request.url, headers: request.headers, body };
      seen.push(recorded);
      const reply = answer(recorded);
      return HttpClientResponse.fromWeb(
        request,
        reply.body === undefined
          ? new Response(null, { status: reply.status })
          : Response.json(reply.body, { status: reply.status }),
      );
    }),
  );
  return { seen, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const verify = (proof: string | undefined, method: string, url: string, accessToken?: string) =>
  verifyDpopProof({
    proof,
    method,
    url,
    nowEpochSeconds: 1_000,
    expectedThumbprint: key.thumbprint,
    ...(accessToken ? { expectedAccessToken: accessToken } : {}),
  });

describe("fwaiCloudLink", () => {
  it("restores the same key from its private bytes and rejects other bytes", () => {
    expect(CloudLink.fwaiDpopKeyFromPrivate(key.privateKey)?.thumbprint).toBe(key.thumbprint);
    expect(CloudLink.fwaiDpopKeyFromPrivate(new Uint8Array(32))).toBeNull();
    expect(CloudLink.fwaiDpopKeyFromPrivate(new Uint8Array(16))).toBeNull();
  });

  it("signs proofs the relay and environments verify", () => {
    const proof = CloudLink.signFwaiDpopProof({
      key,
      method: "post",
      url: "https://relay.test/v1/client/dpop-token?x=1",
      accessToken: "token-1",
      jti: "j",
      issuedAtSeconds: 1_000,
    });
    expect(verify(proof, "POST", "https://relay.test/v1/client/dpop-token", "token-1")).toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(verify(proof, "POST", "https://relay.test/other", "token-1").ok).toBe(false);
  });

  it.effect("exchanges the gateway token as the t3-web client", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => ({
        status: 200,
        body: {
          access_token: "relay-access",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 1800,
          scope: "environment:connect",
        },
      }));
      const response = yield* CloudLink.exchangeRelayToken({
        relayUrl: "https://relay.test",
        gatewayAccessToken: "gateway-token",
        prove,
      }).pipe(Effect.provide(http.layer));
      expect(response.access_token).toBe("relay-access");
      const [request] = http.seen;
      const form = new URLSearchParams(request!.body);
      expect(form.get("client_id")).toBe("t3-web");
      expect(form.get("scope")).toBe("environment:connect");
      expect(form.get("subject_token")).toBe("gateway-token");
      expect(form.get("resource")).toBe("https://relay.test");
      expect(
        verify(request!.headers.dpop, "POST", "https://relay.test/v1/client/dpop-token").ok,
      ).toBe(true);
    }),
  );

  it.effect("connects with the key's thumbprint and the device id", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => ({
        status: 200,
        body: {
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://env.test/",
            wsBaseUrl: "wss://env.test/",
            providerKind: "cloudflare_tunnel",
          },
          credential: "cred-1",
          expiresAt: "2026-12-14T00:00:00.000Z",
        },
      }));
      yield* CloudLink.connectEnvironment({
        relayUrl: "https://relay.test",
        relayAccessToken: "relay-access",
        environmentId: "env-1",
        deviceId: "dev-1",
        thumbprint: key.thumbprint,
        prove,
      }).pipe(Effect.provide(http.layer));
      const [request] = http.seen;
      expect(request!.url).toBe("https://relay.test/v1/environments/env-1/connect");
      expect(request!.headers.authorization).toBe("DPoP relay-access");
      expect(JSON.parse(request!.body)).toEqual({
        deviceId: "dev-1",
        clientProofKeyThumbprint: key.thumbprint,
      });
      expect(verify(request!.headers.dpop, "POST", request!.url, "relay-access").ok).toBe(true);
    }),
  );

  it.effect("reads a pending approval from the environment's token answer", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => ({
        status: 403,
        body: { _tag: "EnvironmentConnectApprovalPendingError", code: "connect_approval_pending" },
      }));
      const error = yield* CloudLink.exchangeEnvironmentToken({
        httpBaseUrl: "https://env.test",
        subjectToken: "cred-1",
        subjectTokenType: "bootstrap",
        clientLabel: "Ada's MacBook",
        prove,
      }).pipe(Effect.provide(http.layer), Effect.flip);
      expect(CloudLink.isFwaiCloudLinkApprovalPending(error)).toBe(true);
      const form = new URLSearchParams(http.seen[0]!.body);
      expect(form.get("subject_token_type")).toBe(
        "urn:t3:params:oauth:token-type:environment-bootstrap",
      );
      expect(form.get("client_label")).toBe("Ada's MacBook");
    }),
  );

  it.effect("builds the socket URL with a ticket and an upgrade proof", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => ({
        status: 200,
        body: { ticket: "ticket-1", expiresAt: "2026-12-14T00:00:00.000Z" },
      }));
      const url = new URL(
        yield* CloudLink.webSocketUrl({
          httpBaseUrl: "https://env.test/",
          wsBaseUrl: "wss://env.test/",
          accessToken: "env-access",
          prove,
        }).pipe(Effect.provide(http.layer)),
      );
      expect(http.seen[0]!.url).toBe("https://env.test/api/auth/websocket-ticket/rpc");
      expect(url.pathname).toBe("/ws");
      expect(url.searchParams.get("wsTicket")).toBe("ticket-1");
      expect(url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM)).toBe(
        String(ORCHESTRATION_PROTOCOL_VERSION),
      );
      expect(
        verify(url.searchParams.get("dpop") ?? undefined, "GET", "https://env.test/ws", "ticket-1")
          .ok,
      ).toBe(true);
    }),
  );

  it.effect("builds the sync agent socket URL on the environment's HTTP origin", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => ({
        status: 200,
        body: { ticket: "ticket-2", expiresAt: "2026-12-14T00:00:00.000Z" },
      }));
      const url = new URL(
        yield* CloudLink.syncAgentSocketUrl({
          httpBaseUrl: "https://env.test/base/",
          accessToken: "env-access",
          prove,
        }).pipe(Effect.provide(http.layer)),
      );
      expect(http.seen[0]!.url).toBe("https://env.test/base/api/auth/websocket-ticket/rpc");
      expect(`${url.protocol}//${url.host}${url.pathname}`).toBe(
        "wss://env.test/base/api/fwai/sync/agent",
      );
      expect(url.searchParams.get("wsTicket")).toBe("ticket-2");
      expect(
        verify(
          url.searchParams.get("dpop") ?? undefined,
          "GET",
          "https://env.test/base/api/fwai/sync/agent",
          "ticket-2",
        ).ok,
      ).toBe(true);
    }),
  );
});
