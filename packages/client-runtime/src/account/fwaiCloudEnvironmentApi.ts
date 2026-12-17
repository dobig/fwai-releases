import {
  FwaiCloudEnvironmentErrorBody,
  FwaiCloudEnvironmentErrorCode,
  FwaiCloudEnvironmentStatus,
} from "@t3tools/contracts";
import * as FwaiGateway from "@t3tools/shared/fwaiGateway";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

/** The control plane's routes and the gateway grant, all with the app's own fwai access token. */
export interface FwaiCloudEnvironmentApiOptions {
  /** Origin of `fwai-cloud serve` (`T3CODE_FWAI_CLOUD_URL`). */
  readonly cloudUrl: string;
  readonly gateway: FwaiGateway.FwaiGatewayConfig;
  readonly httpClient: Layer.Layer<HttpClient.HttpClient>;
}

export class FwaiCloudEnvironmentRequestError extends Schema.TaggedError<FwaiCloudEnvironmentRequestError>()(
  "FwaiCloudEnvironmentRequestError",
  {
    code: FwaiCloudEnvironmentErrorCode,
    status: Schema.optionalKey(Schema.Number),
    /** Text from the control plane, shown after the client's own message. */
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? this.code;
  }
}

export const isFwaiCloudEnvironmentRequestError = Schema.is(FwaiCloudEnvironmentRequestError);

export interface FwaiCloudEnvironmentApi {
  readonly entitled: (accessToken: string) => Promise<boolean>;
  readonly status: (accessToken: string) => Promise<FwaiCloudEnvironmentStatus>;
  /** Asks for the environment to run and answers at once; follow `status` from there. */
  readonly start: (accessToken: string) => Promise<FwaiCloudEnvironmentStatus>;
  /** Asks for the environment to stop and answers at once; follow `status` from there. */
  readonly stop: (accessToken: string) => Promise<FwaiCloudEnvironmentStatus>;
}

/**
 * Every call is short and idempotent, so a slow or lost one is retried rather than waited on
 * (Cloudflare's 100 s cap, edge proxies on lossy links).
 */
const REQUEST_TIMEOUT = Duration.seconds(10);
/** start and stop authorize with the gateway first. */
const OPERATION_TIMEOUT = Duration.seconds(15);
/** Tells the control plane not to hold the request open until the operation settles. */
const ANSWER_AT_ONCE = '{"wait":false}';

/** A failure worth asking again: the network, a timeout, or a proxy or gateway in between. */
export function isRetryableFwaiCloudEnvironmentError(cause: unknown): boolean {
  return (
    isFwaiCloudEnvironmentRequestError(cause) &&
    (cause.code === "unreachable" ||
      (cause.code === "unknown" && cause.status !== undefined && cause.status >= 500))
  );
}
const decodeErrorBody = Schema.decodeUnknownOption(FwaiCloudEnvironmentErrorBody);
const isKnownCode = Schema.is(
  Schema.Literals(["not_entitled", "capacity_full", "provision_failed"]),
);

function errorFromBody(status: number, body: unknown): FwaiCloudEnvironmentRequestError {
  const decoded = decodeErrorBody(body);
  const fields = decoded._tag === "Some" ? decoded.value : {};
  const raw = typeof fields.error === "string" ? fields.error : fields.code;
  const detail =
    typeof fields.message === "string" && fields.message !== "" ? fields.message : null;
  const code: FwaiCloudEnvironmentErrorCode = isKnownCode(raw)
    ? raw
    : status === 401
      ? "unauthorized"
      : status === 403
        ? "not_entitled"
        : "unknown";
  return new FwaiCloudEnvironmentRequestError({
    code,
    status,
    ...(detail === null ? {} : { detail }),
  });
}

const unreachable = (cause: unknown) =>
  new FwaiCloudEnvironmentRequestError({
    code: "unreachable",
    ...(cause instanceof Error ? { detail: cause.message } : {}),
    cause,
  });

export function makeFwaiCloudEnvironmentApi(
  options: FwaiCloudEnvironmentApiOptions,
): FwaiCloudEnvironmentApi {
  const url = (path: string) => new URL(path, options.cloudUrl).toString();

  /** Sends one request; the body of a 2xx answer, or a coded error. */
  const send = Effect.fn("FwaiCloudEnvironmentApi.send")(function* (
    request: HttpClientRequest.HttpClientRequest,
    accessToken: string,
    timeout: Duration.Duration = REQUEST_TIMEOUT,
  ) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client
      .execute(
        request.pipe(HttpClientRequest.acceptJson, HttpClientRequest.bearerToken(accessToken)),
      )
      .pipe(
        // Trace headers would need their own CORS allowance on the control plane.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout(timeout),
        Effect.mapError(unreachable),
      );
    const body: unknown = yield* response.json.pipe(Effect.orElseSucceed(() => null));
    if (response.status < 200 || response.status >= 300) {
      return yield* errorFromBody(response.status, body);
    }
    return { status: response.status, body };
  });

  const decodeStatus = Schema.decodeUnknownEffect(FwaiCloudEnvironmentStatus);
  const unreadable = (status: number) => (cause: unknown) =>
    new FwaiCloudEnvironmentRequestError({
      code: "unknown",
      status,
      detail: "The cloud environment service sent an answer this app cannot read.",
      cause,
    });

  const run = <A>(
    effect: Effect.Effect<A, FwaiCloudEnvironmentRequestError, HttpClient.HttpClient>,
  ) => Effect.runPromise(effect.pipe(Effect.provide(options.httpClient)));

  const operation = (path: string, accessToken: string) =>
    run(
      send(
        HttpClientRequest.post(url(path)).pipe(
          HttpClientRequest.bodyText(ANSWER_AT_ONCE, "application/json"),
        ),
        accessToken,
        OPERATION_TIMEOUT,
      ).pipe(
        Effect.flatMap((answer) =>
          decodeStatus(answer.body).pipe(Effect.mapError(unreadable(answer.status))),
        ),
      ),
    );

  return {
    // The same introspection the account session reads `fwai_access` from.
    entitled: (accessToken) =>
      run(
        FwaiGateway.introspect(options.gateway, accessToken).pipe(
          Effect.map(FwaiGateway.introspectionAllowsCloudEnvironment),
          Effect.mapError(unreachable),
        ),
      ),
    status: (accessToken) =>
      run(
        send(HttpClientRequest.get(url("/v1/cloud-environment")), accessToken).pipe(
          Effect.flatMap((answer) =>
            decodeStatus(answer.body).pipe(Effect.mapError(unreadable(answer.status))),
          ),
        ),
      ),
    start: (accessToken) => operation("/v1/cloud-environment/start", accessToken),
    stop: (accessToken) => operation("/v1/cloud-environment/stop", accessToken),
  };
}
