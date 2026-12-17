/**
 * How a local fwai server reaches its account's cloud environment: relay token, relay connect,
 * the environment's `/oauth/token` and RPC socket ticket. Stateless. Here, not in client-runtime,
 * so `apps/server` does not depend on client-runtime's platform-bound signers.
 */
import { p256 } from "@noble/curves/nist";
import { sha256 } from "@noble/hashes/sha2";
import {
  FWAI_SYNC_AGENT_PATH,
  FwaiCloudEnvironmentStatus,
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import {
  RelayAccessTokenType,
  RelayDpopAccessTokenResponse,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectResponse,
  RelayJwtSubjectTokenType,
  RelayWebClientId,
} from "@t3tools/contracts/relay";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

import { computeDpopAccessTokenHash, computeDpopJwkThumbprint } from "./dpop.ts";
import { type DpopPublicJwk, normalizeDpopHtu } from "./dpopCommon.ts";

/**
 * The relay public client a local fwai server exchanges its gateway token as. `t3-web` grants
 * only `environment:connect`/`environment:status`, and the relay does not compare it with the
 * gateway token's own client.
 */
const FWAI_ENVIRONMENT_RELAY_CLIENT_ID = RelayWebClientId;
const FWAI_ENVIRONMENT_RELAY_SCOPE = "environment:connect" as const;

const REQUEST_TIMEOUT = Duration.seconds(20);

// DPoP key and proofs (RFC 9449), signed in process with a P-256 key the caller keeps.

export interface FwaiDpopKey {
  readonly privateKey: Uint8Array;
  readonly publicJwk: DpopPublicJwk;
  /** RFC 7638 thumbprint of `publicJwk`. */
  readonly thumbprint: string;
}

export function generateFwaiDpopPrivateKey(): Uint8Array {
  return p256.utils.randomPrivateKey();
}

/** The key for a stored private key, or null when the bytes are not a P-256 scalar. */
export function fwaiDpopKeyFromPrivate(privateKey: Uint8Array): FwaiDpopKey | null {
  if (privateKey.length !== 32 || !p256.utils.isValidPrivateKey(privateKey)) return null;
  const point = p256.getPublicKey(privateKey, false);
  const publicJwk: DpopPublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: Base64Url.encode(point.slice(1, 33)),
    y: Base64Url.encode(point.slice(33, 65)),
  };
  return { privateKey, publicJwk, thumbprint: computeDpopJwkThumbprint(publicJwk) };
}

const utf8 = (value: string) => new TextEncoder().encode(value);
const segment = (value: unknown) => Base64Url.encode(utf8(JSON.stringify(value)));

export function signFwaiDpopProof(input: {
  readonly key: FwaiDpopKey;
  readonly method: string;
  readonly url: string;
  readonly accessToken?: string | undefined;
  readonly jti: string;
  readonly issuedAtSeconds: number;
}): string {
  const htu = normalizeDpopHtu(input.url);
  if (htu === null) throw new Error(`DPoP URL is invalid: ${input.url}`);
  const header = segment({ typ: "dpop+jwt", alg: "ES256", jwk: input.key.publicJwk });
  const payload = segment({
    htm: input.method.toUpperCase(),
    htu,
    jti: input.jti,
    iat: input.issuedAtSeconds,
    ...(input.accessToken ? { ath: computeDpopAccessTokenHash(input.accessToken) } : {}),
  });
  const signature = p256
    .sign(sha256(utf8(`${header}.${payload}`)), input.key.privateKey, { prehash: false })
    .toCompactRawBytes();
  return `${header}.${payload}.${Base64Url.encode(signature)}`;
}

/** Signs a proof for one request; callers bind their key, clock and id source. */
export type FwaiDpopProver = (input: {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly accessToken?: string;
}) => Effect.Effect<string>;

// Requests.

export const FwaiCloudLinkStep = Schema.Literals([
  "cloud-environment",
  "relay-token",
  "relay-connect",
  "environment-token",
  "websocket-ticket",
]);
export type FwaiCloudLinkStep = typeof FwaiCloudLinkStep.Type;

export class FwaiCloudLinkRequestError extends Schema.TaggedError<FwaiCloudLinkRequestError>()(
  "FwaiCloudLinkRequestError",
  {
    step: FwaiCloudLinkStep,
    /** Absent when the request never got an answer. */
    status: Schema.optional(Schema.Number),
    /** The body's `code` or `error`, when it has one. */
    code: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `${this.step} failed${this.status === undefined ? "" : ` (${this.status}${this.code ? ` ${this.code}` : ""})`}`;
  }
}

/** The environment holds this device for approval on the host (`connect_approval_pending`). */
export const isFwaiCloudLinkApprovalPending = (error: FwaiCloudLinkRequestError) =>
  error.step === "environment-token" && error.code === "connect_approval_pending";

const ErrorBody = Schema.Struct({
  code: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

const send = Effect.fn("fwaiCloudLink.send")(function* <S extends Schema.Top>(
  step: FwaiCloudLinkStep,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
) {
  const client = yield* HttpClient.HttpClient;
  const response: HttpClientResponse.HttpClientResponse = yield* client
    .execute(HttpClientRequest.acceptJson(request))
    .pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((cause) => new FwaiCloudLinkRequestError({ step, cause })),
    );
  const body = yield* response.json.pipe(Effect.option);
  if (response.status < 200 || response.status >= 300) {
    const decoded = Option.flatMap(body, decodeErrorBody);
    const code = Option.isSome(decoded) ? (decoded.value.code ?? decoded.value.error) : undefined;
    return yield* new FwaiCloudLinkRequestError({
      step,
      status: response.status,
      ...(code === undefined ? {} : { code }),
    });
  }
  if (Option.isNone(body)) {
    return yield* new FwaiCloudLinkRequestError({ step, status: response.status });
  }
  return yield* (
    Schema.decodeEffect(schema)(body.value) as Effect.Effect<
      S["Type"],
      Schema.SchemaError,
      S["DecodingServices"]
    >
  ).pipe(
    Effect.mapError(
      (cause) => new FwaiCloudLinkRequestError({ step, status: response.status, cause }),
    ),
  );
});

const relayEndpoint = (relayUrl: string, path: string) => new URL(path, relayUrl).toString();
const environmentEndpoint = (httpBaseUrl: string, path: string) =>
  new URL(path.replace(/^\//u, ""), httpBaseUrl.endsWith("/") ? httpBaseUrl : `${httpBaseUrl}/`)
    .href;

/** The account's cloud environment as the control plane (`fwai-cloud serve`) reports it. */
export const fetchCloudEnvironment = Effect.fn("fwaiCloudLink.fetchCloudEnvironment")(
  function* (input: { readonly cloudUrl: string; readonly gatewayAccessToken: string }) {
    return yield* send(
      "cloud-environment",
      HttpClientRequest.get(new URL("/v1/cloud-environment", input.cloudUrl).toString()).pipe(
        HttpClientRequest.bearerToken(input.gatewayAccessToken),
      ),
      FwaiCloudEnvironmentStatus,
    );
  },
);

/** A DPoP-bound relay access token for `environment:connect`, from the gateway routing token. */
export const exchangeRelayToken = Effect.fn("fwaiCloudLink.exchangeRelayToken")(function* (input: {
  readonly relayUrl: string;
  readonly gatewayAccessToken: string;
  readonly prove: FwaiDpopProver;
}) {
  const url = relayEndpoint(input.relayUrl, "/v1/client/dpop-token");
  const proof = yield* input.prove({ method: "POST", url });
  return yield* send(
    "relay-token",
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeader("dpop", proof),
      HttpClientRequest.bodyUrlParams({
        grant_type: RelayDpopTokenExchangeGrantType,
        subject_token: input.gatewayAccessToken,
        subject_token_type: RelayJwtSubjectTokenType,
        requested_token_type: RelayAccessTokenType,
        resource: input.relayUrl,
        scope: FWAI_ENVIRONMENT_RELAY_SCOPE,
        client_id: FWAI_ENVIRONMENT_RELAY_CLIENT_ID,
      }),
    ),
    RelayDpopAccessTokenResponse,
  );
});

/** A one-time environment credential bound to this key, and where the environment answers. */
export const connectEnvironment = Effect.fn("fwaiCloudLink.connectEnvironment")(function* (input: {
  readonly relayUrl: string;
  readonly relayAccessToken: string;
  readonly environmentId: string;
  readonly deviceId: string;
  readonly thumbprint: string;
  readonly prove: FwaiDpopProver;
}) {
  const url = relayEndpoint(
    input.relayUrl,
    `/v1/environments/${encodeURIComponent(input.environmentId)}/connect`,
  );
  const proof = yield* input.prove({ method: "POST", url, accessToken: input.relayAccessToken });
  return yield* send(
    "relay-connect",
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({
        authorization: `DPoP ${input.relayAccessToken}`,
        dpop: proof,
      }),
      HttpClientRequest.bodyJsonUnsafe({
        deviceId: input.deviceId,
        clientProofKeyThumbprint: input.thumbprint,
      }),
    ),
    RelayEnvironmentConnectResponse,
  );
});

/**
 * A DPoP-bound environment access token, from a relay credential or, to renew, from the current
 * access token. The label is what approvers see while the device waits.
 */
export const exchangeEnvironmentToken = Effect.fn("fwaiCloudLink.exchangeEnvironmentToken")(
  function* (input: {
    readonly httpBaseUrl: string;
    readonly subjectToken: string;
    readonly subjectTokenType: "bootstrap" | "access";
    readonly clientLabel: string;
    readonly clientOs?: string;
    readonly prove: FwaiDpopProver;
  }) {
    const url = environmentEndpoint(input.httpBaseUrl, "/oauth/token");
    const proof = yield* input.prove({ method: "POST", url });
    return yield* send(
      "environment-token",
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeader("dpop", proof),
        HttpClientRequest.bodyUrlParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: input.subjectToken,
          subject_token_type:
            input.subjectTokenType === "access"
              ? AuthAccessTokenType
              : AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
          client_label: input.clientLabel,
          client_device_type: "desktop",
          ...(input.clientOs ? { client_os: input.clientOs } : {}),
        }),
      ),
      AuthAccessTokenResult,
    );
  },
);

const WebSocketTicket = Schema.Struct({ ticket: Schema.String });

/**
 * `url` with a DPoP-bound RPC ticket. A WebSocket cannot set headers, so the upgrade's proof rides
 * in the `dpop` query parameter and names the socket URL without its query.
 */
const ticketedSocketUrl = Effect.fn("fwaiCloudLink.ticketedSocketUrl")(function* (input: {
  readonly httpBaseUrl: string;
  readonly url: URL;
  readonly accessToken: string;
  readonly prove: FwaiDpopProver;
  readonly params?: Readonly<Record<string, string>> | undefined;
}) {
  const ticketUrl = environmentEndpoint(input.httpBaseUrl, "/api/auth/websocket-ticket/rpc");
  const ticketProof = yield* input.prove({
    method: "POST",
    url: ticketUrl,
    accessToken: input.accessToken,
  });
  const issued = yield* send(
    "websocket-ticket",
    HttpClientRequest.post(ticketUrl).pipe(
      HttpClientRequest.setHeaders({
        authorization: `DPoP ${input.accessToken}`,
        dpop: ticketProof,
      }),
    ),
    WebSocketTicket,
  );
  const url = new URL(input.url);
  const upgradeProof = yield* input.prove({
    method: "GET",
    url: `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}${url.pathname}`,
    accessToken: issued.ticket,
  });
  url.searchParams.set("wsTicket", issued.ticket);
  url.searchParams.set("dpop", upgradeProof);
  for (const [name, value] of Object.entries(input.params ?? {})) {
    url.searchParams.set(name, value);
  }
  return url.toString();
});

/** The environment's `/ws` URL with a DPoP-bound RPC ticket. */
export const webSocketUrl = Effect.fn("fwaiCloudLink.webSocketUrl")(function* (input: {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly accessToken: string;
  readonly prove: FwaiDpopProver;
  /** Extra query parameters, e.g. client metadata. */
  readonly params?: Readonly<Record<string, string>>;
}) {
  const url = new URL(input.wsBaseUrl);
  if (url.pathname === "" || url.pathname === "/") url.pathname = "/ws";
  // `/ws` refuses a client that does not name its orchestration protocol (426).
  const params = {
    ...input.params,
    [ORCHESTRATION_PROTOCOL_QUERY_PARAM]: String(ORCHESTRATION_PROTOCOL_VERSION),
  };
  return yield* ticketedSocketUrl({ ...input, url, params });
});

/**
 * The environment's cloud sync agent socket (`FWAI_SYNC_AGENT_PATH`) with a fresh ticket, for
 * Mutagen's transport; it authenticates like `/ws`. The caller appends Mutagen's query.
 */
export const syncAgentSocketUrl = Effect.fn("fwaiCloudLink.syncAgentSocketUrl")(function* (input: {
  readonly httpBaseUrl: string;
  readonly accessToken: string;
  readonly prove: FwaiDpopProver;
}) {
  const url = new URL(environmentEndpoint(input.httpBaseUrl, FWAI_SYNC_AGENT_PATH));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return yield* ticketedSocketUrl({ ...input, url });
});
