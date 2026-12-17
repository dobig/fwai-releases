import * as Schema from "effect/Schema";

/**
 * The account's cloud environment as the control plane (`fwai-cloud serve`, infra/cloud-host)
 * reports it. Fields a newer control plane adds are ignored; missing optional ones
 * decode to their defaults so an older one still reads.
 */
export const FwaiCloudEnvironmentState = Schema.Literals([
  "none",
  "starting",
  "running",
  "stopped",
  "error",
]);
export type FwaiCloudEnvironmentState = typeof FwaiCloudEnvironmentState.Type;

/**
 * What a `starting` (or, while stopping, `stopped`) environment is doing now. `queued` is the
 * multi-node controller's while it picks a computer. Read with `fwaiCloudEnvironmentStage`, so a
 * stage a newer control plane adds reads as none rather than failing the answer.
 */
export const FwaiCloudEnvironmentStage = Schema.Literals([
  "queued",
  "creating",
  "starting-container",
  "awaiting-sign-in",
  "signing-in",
  "connecting-tunnel",
  "ready",
  "stopping",
]);
export type FwaiCloudEnvironmentStage = typeof FwaiCloudEnvironmentStage.Type;
const isFwaiCloudEnvironmentStage = Schema.is(FwaiCloudEnvironmentStage);

/** The Connect sign-in the container started; the client approves it with its own account. */
export const FwaiCloudEnvironmentDeviceCode = Schema.Struct({
  userCode: Schema.String,
  expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type FwaiCloudEnvironmentDeviceCode = typeof FwaiCloudEnvironmentDeviceCode.Type;

/**
 * `GET /v1/cloud-environment`, and the answer of `POST .../start` and `.../stop`. With the body
 * `{"wait": false}` start and stop answer at once and clients follow GET; without it (older
 * clients) they answer once settled.
 */
export const FwaiCloudEnvironmentStatus = Schema.Struct({
  state: FwaiCloudEnvironmentState,
  environmentId: Schema.optional(Schema.NullOr(Schema.String)),
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  bound: Schema.optional(Schema.Boolean),
  /** Why the state is `error`, or why the last sign-in did not link. */
  detail: Schema.optional(Schema.NullOr(Schema.String)),
  /** As `detail`; what an earlier contract named it. */
  message: Schema.optional(Schema.NullOr(Schema.String)),
  stage: Schema.optional(Schema.NullOr(Schema.String)),
  /** When `stage` began (ISO). */
  stageSince: Schema.optional(Schema.NullOr(Schema.String)),
  /** A Connect sign-in waiting for the account's approval. */
  pendingDeviceCode: Schema.optional(Schema.NullOr(FwaiCloudEnvironmentDeviceCode)),
});
export type FwaiCloudEnvironmentStatus = typeof FwaiCloudEnvironmentStatus.Type;

/** The status's stage when this client knows it. */
export const fwaiCloudEnvironmentStage = (
  status: Pick<FwaiCloudEnvironmentStatus, "stage">,
): FwaiCloudEnvironmentStage | null =>
  isFwaiCloudEnvironmentStage(status.stage) ? status.stage : null;

/** `POST /v1/cloud-environment/start`: the status, as GET reads it. */
export const FwaiCloudEnvironmentStartResponse = FwaiCloudEnvironmentStatus;
export type FwaiCloudEnvironmentStartResponse = typeof FwaiCloudEnvironmentStartResponse.Type;

/** Error codes the control plane answers with; anything else reads as `unknown`. */
export const FwaiCloudEnvironmentErrorCode = Schema.Literals([
  "not_entitled",
  "capacity_full",
  "provision_failed",
  "unauthorized",
  "unreachable",
  "timeout",
  "unknown",
]);
export type FwaiCloudEnvironmentErrorCode = typeof FwaiCloudEnvironmentErrorCode.Type;

/** An error body: `{ error: code, message? }`; `code` is read too. */
export const FwaiCloudEnvironmentErrorBody = Schema.Struct({
  error: Schema.optional(Schema.Unknown),
  code: Schema.optional(Schema.Unknown),
  message: Schema.optional(Schema.Unknown),
});
export type FwaiCloudEnvironmentErrorBody = typeof FwaiCloudEnvironmentErrorBody.Type;
