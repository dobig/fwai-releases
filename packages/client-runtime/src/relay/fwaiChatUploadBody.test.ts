import { RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { chatFailure } from "./chatConversations.ts";

import * as FwaiChatRelay from "./fwaiChatRelay.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";

// fwai: mobile sends a video as a native Blob through the typed relay client (plan §7.2).

interface Sent {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

function clerkToken(subject: string): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "RS256" })}.${encode({ sub: subject, nonce: "n" })}.c2lnbmF0dXJl`;
}

const ATTACHMENT = {
  attachment: {
    id: "att-1",
    kind: "file",
    name: "clip.mp4",
    mimeType: "video/mp4",
    sizeBytes: 5,
  },
  expiresAt: "2999-01-01T00:00:00.000Z",
};

/** A relay that issues tokens and answers uploads with `answer`, recording what it was sent. */
function relay(answer: (sent: Sent, attempt: number) => Response) {
  const sent: Array<Sent> = [];
  let tokens = 0;
  const fetchFn = ((input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/client/dpop-token")) {
      tokens += 1;
      return Promise.resolve(
        Response.json({
          access_token: `token-${tokens}`,
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 1_800,
          scope: RelayEnvironmentConnectScope,
        }),
      );
    }
    const headers = new Headers(init?.headers);
    const request: Sent = {
      url,
      authorization: headers.get("authorization"),
      body: init?.body,
    };
    sent.push(request);
    return Promise.resolve(answer(request, sent.length));
  }) satisfies typeof globalThis.fetch;
  const layer = ManagedRelay.layer({
    relayUrl: "https://relay.example.test",
    clientId: "t3-mobile",
  }).pipe(
    Layer.provide(
      Layer.succeed(
        ManagedRelay.ManagedRelayDpopSigner,
        ManagedRelay.ManagedRelayDpopSigner.of({
          thumbprint: Effect.succeed("client-thumbprint"),
          createProof: (input) => Effect.succeed(`proof:${input.url}`),
        }),
      ),
    ),
    Layer.provide(RpcHttp.layerRemoteHttpClient(fetchFn)),
  );
  return { sent, layer, tokens: () => tokens };
}

const upload = (body: Uint8Array | Blob) =>
  Effect.flatMap(ManagedRelay.ManagedRelayClient, (client) =>
    client.chatCall({
      clerkToken: clerkToken("usr_me"),
      request: FwaiChatRelay.uploadAttachment("c1", "clip.mp4", body),
    }),
  );

const blob = () => new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: "video/mp4" });

describe("uploading a chat attachment as a Blob", () => {
  it.effect("sends the Blob itself, with its length, through the typed client", () => {
    const fake = relay(() => Response.json(ATTACHMENT));
    const video = blob();
    return Effect.gen(function* () {
      const { attachment } = yield* upload(video);
      expect(attachment.mimeType).toBe("video/mp4");
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]!.url).toContain("/v1/chat/conversations/c1/attachments?name=clip.mp4");
      // fetch takes the length from the Blob; the header is fetch's to set.
      expect(fake.sent[0]!.body).toBe(video);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect("swaps in a Raw body with the Blob's length only while one is set", () =>
    Effect.gen(function* () {
      const bodies: Array<HttpBody.HttpBody> = [];
      const client = FwaiChatRelay.fwaiUploadBodyClient(
        HttpClient.make((request) => {
          bodies.push(request.body);
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}")));
        }),
      );
      const request = HttpClientRequest.post("https://relay.example.test/x").pipe(
        HttpClientRequest.bodyUint8Array(new Uint8Array(0)),
      );
      const video = blob();
      yield* client
        .execute(request)
        .pipe(Effect.provideService(FwaiChatRelay.FwaiUploadBody, video));
      yield* client.execute(request);
      expect(bodies[0]).toMatchObject({ _tag: "Raw", body: video, contentLength: 5 });
      expect(bodies[1]).toMatchObject({ _tag: "Uint8Array" });
    }),
  );

  it.effect("leaves other calls alone: bytes go as they are, before and after a Blob", () => {
    const fake = relay(() => Response.json(ATTACHMENT));
    const bytes = new Uint8Array([9, 8, 7]);
    return Effect.gen(function* () {
      yield* upload(bytes);
      yield* upload(blob());
      yield* upload(bytes);
      expect(fake.sent[0]!.body).toBeInstanceOf(Uint8Array);
      expect([...(fake.sent[0]!.body as Uint8Array)]).toEqual([9, 8, 7]);
      expect(fake.sent[1]!.body).toBeInstanceOf(Blob);
      expect(fake.sent[2]!.body).toBeInstanceOf(Uint8Array);
      expect([...(fake.sent[2]!.body as Uint8Array)]).toEqual([9, 8, 7]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect("sends the same Blob again after the relay rejects a stale token", () => {
    const fake = relay((_, attempt) =>
      attempt === 1
        ? Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "trace-stale",
            },
            { status: 401 },
          )
        : Response.json(ATTACHMENT),
    );
    const video = blob();
    return Effect.gen(function* () {
      yield* upload(video);
      expect(fake.sent.map((sent) => sent.authorization)).toEqual(["DPoP token-1", "DPoP token-2"]);
      expect(fake.sent.map((sent) => sent.body)).toEqual([video, video]);
      expect(fake.sent[1]!.body).toBe(video);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect("keeps the relay's typed refusal", () => {
    const fake = relay(() =>
      Response.json(
        { _tag: "RelayChatRefusedError", code: "attachment_too_large", traceId: "trace-big" },
        { status: 403 },
      ),
    );
    return Effect.gen(function* () {
      const error = yield* upload(blob()).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "ManagedRelayRequestFailedError",
        cause: { _tag: "RelayChatRefusedError", code: "attachment_too_large" },
      });
      expect(chatFailure(error)).toBe("attachment_too_large");
    }).pipe(Effect.provide(fake.layer));
  });
});
