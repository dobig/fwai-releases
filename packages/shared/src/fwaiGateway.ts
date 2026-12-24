/**
 * The llm_gateway account protocol (sign-in, refresh, sign-out, introspection,
 * device code) shared by every fwai surface. Contract: dobig/llm_gateway#520.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

export const FWAI_DEFAULT_GATEWAY_URL = "https://api.fwaii.com";
export const FWAI_DEFAULT_CLIENT_ID = "fwai";
/**
 * The gateway client of an environment's model-forwarding session (llm_gateway#758). Fixed:
 * `T3CODE_FWAI_CLIENT_ID` overrides the account client only, which may not forward.
 */
export const FWAI_ENVIRONMENT_CLIENT_ID = "fwai_environment";
export const FWAI_DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

const GATEWAY_REQUEST_TIMEOUT = Duration.seconds(15);

export interface FwaiGatewayConfig {
  /** Origin of the gateway, e.g. `https://api.fwaii.com`. */
  readonly gatewayUrl: string;
  readonly clientId: string;
}

/** What the gateway records for the installation a session belongs to. */
export interface FwaiDeviceInfo {
  readonly deviceName: string;
  readonly platform: string;
  readonly appVersion: string;
}

/**
 * Accepts a configured gateway URL and returns its origin, or null when it is
 * not an absolute https URL (http is allowed for loopback, for local gateways).
 */
export function normalizeFwaiGatewayUrl(value: string | undefined | null): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const loopback =
      url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export const FwaiGatewayUser = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  email: Schema.optional(Schema.String),
});
export type FwaiGatewayUser = typeof FwaiGatewayUser.Type;

/** `/oauth/token` response; also the token part of a login response. */
export const FwaiGatewayTokenResponse = Schema.Struct({
  token_type: Schema.String,
  access_token: Schema.String,
  refresh_token: Schema.String,
  /** 0 means the access token does not expire (it is revoked through its refresh token). */
  expires_in: Schema.Number,
  installation_id: Schema.optional(Schema.String),
});
export type FwaiGatewayTokenResponse = typeof FwaiGatewayTokenResponse.Type;

export const FwaiGatewayLoginResponse = Schema.Struct({
  ...FwaiGatewayTokenResponse.fields,
  user: FwaiGatewayUser,
});
export type FwaiGatewayLoginResponse = typeof FwaiGatewayLoginResponse.Type;

/** `409` from `/v1/auth/login`: the password was right, now a mailed code is needed. */
export const FwaiGatewayLoginChallenge = Schema.Struct({
  error: Schema.Literal("email_code_required"),
  challenge_id: Schema.String,
  email_hint: Schema.String,
  expires_in: Schema.Number,
  /** False when the resend cooldown suppressed a new mail; the previous code still works. */
  sent: Schema.Boolean,
});
export type FwaiGatewayLoginChallenge = typeof FwaiGatewayLoginChallenge.Type;

export const FwaiGatewayIntrospection = Schema.Struct({
  active: Schema.Boolean,
  sub: Schema.optional(Schema.String),
  // Same value as the members directory's; absent from gateways that predate it.
  username: Schema.optional(Schema.String),
  account_id: Schema.optional(Schema.String),
  client_id: Schema.optional(Schema.String),
  scopes: Schema.optional(Schema.Array(Schema.String)),
  user_status: Schema.optional(Schema.String),
  fwai_access: Schema.Struct({
    allowed: Schema.Boolean,
    via: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  // llm_gateway#629; absent from gateways that predate it, null outside an organization.
  organization: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        role: Schema.Literals(["owner", "member"]),
        project_ids: Schema.Array(Schema.String),
        // llm_gateway#661; absent from gateways that predate it, which means "not allowed".
        allow_external_sharing: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  // Read only through `fwaiTunnelLimit`; Unknown so a malformed value cannot fail sign-in.
  fwai_tunnel_limit: Schema.optional(Schema.Unknown),
  // The admin grant for a cloud environment; read through `introspectionAllowsCloudEnvironment`.
  fwai_cloud_environment: Schema.optional(Schema.Unknown),
});
export type FwaiGatewayIntrospection = typeof FwaiGatewayIntrospection.Type;

/**
 * The account's fwai Connect managed tunnel cap as the gateway computed it, or null when the
 * gateway predates it or sends something that is not a non-negative integer.
 */
export function fwaiTunnelLimit(result: FwaiGatewayIntrospection): number | null {
  const limit = result.fwai_tunnel_limit;
  return typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0 ? limit : null;
}

/**
 * `GET /v1/me/organization`. With a fwai token an org owner gets every project, and `member`
 * marks their own; everyone else gets only their projects (llm_gateway#629).
 */
const FwaiGatewayProjectWindow = Schema.Struct({
  used_percent: Schema.Number,
  // Spent to its cap: requests on it are refused until it resets. Absent on older gateways.
  exhausted: Schema.optional(Schema.Boolean),
});

export const FwaiGatewayOrganizationResponse = Schema.Struct({
  organization: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      role: Schema.Literals(["owner", "member"]),
      // llm_gateway#661; absent from gateways that predate it, which means "not allowed".
      allow_external_sharing: Schema.optional(Schema.Boolean),
    }),
  ),
  projects: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      // Gateways that predate llm_gateway#629 list only the caller's own projects.
      member: Schema.optional(Schema.Boolean),
      // Quota fields, absent on gateways that predate them: whether the caller has an allowance
      // here, and how much of each window is used (0-100).
      has_allowance: Schema.optional(Schema.Boolean),
      five_hour: Schema.optional(Schema.NullOr(FwaiGatewayProjectWindow)),
      week: Schema.optional(Schema.NullOr(FwaiGatewayProjectWindow)),
    }),
  ),
  /** The project the caller's requests draw on when they name none; null outside any. */
  current_project_id: Schema.optional(Schema.NullOr(Schema.String)),
  // llm_gateway#851, absent from gateways that predate it: the member's chosen source
  // ("organization" or "personal"), what their next request draws on, and why the organization's
  // allowance cannot be drawn on (null when it can).
  current_source: Schema.optional(Schema.NullOr(Schema.String)),
  effective_source: Schema.optional(Schema.NullOr(Schema.String)),
  organization_unavailable: Schema.optional(Schema.NullOr(Schema.String)),
  /** The member's own plans, read like a project; `X-FWAI-Project: personal` draws on them. */
  personal: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        has_allowance: Schema.optional(Schema.Boolean),
        five_hour: Schema.optional(Schema.NullOr(FwaiGatewayProjectWindow)),
        week: Schema.optional(Schema.NullOr(FwaiGatewayProjectWindow)),
      }),
    ),
  ),
});
export type FwaiGatewayOrganizationResponse = typeof FwaiGatewayOrganizationResponse.Type;

/** One colleague from `GET /v1/me/organization/members`. Never carries an email. */
export const FwaiGatewayOrganizationMember = Schema.Struct({
  user_id: Schema.String,
  username: Schema.String,
  role: Schema.Literals(["owner", "member"]),
  project_ids: Schema.Array(Schema.String),
});
export type FwaiGatewayOrganizationMember = typeof FwaiGatewayOrganizationMember.Type;

export const FwaiGatewayOrganizationMembersResponse = Schema.Struct({
  members: Schema.Array(FwaiGatewayOrganizationMember),
  next_cursor: Schema.NullOr(Schema.String),
});
export type FwaiGatewayOrganizationMembersResponse =
  typeof FwaiGatewayOrganizationMembersResponse.Type;

/** The gateway accepts at most this many ids per members lookup. */
export const FWAI_MEMBER_IDS_LIMIT = 100;

export const FwaiGatewayDeviceCode = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optional(Schema.String),
  expires_in: Schema.Number,
  interval: Schema.optional(Schema.Number),
});
export type FwaiGatewayDeviceCode = typeof FwaiGatewayDeviceCode.Type;

const FwaiGatewayErrorBody = Schema.Struct({
  error: Schema.String,
  retry_after: Schema.optional(Schema.Number),
  blockers: Schema.optional(Schema.Array(Schema.String)),
});
const decodeErrorBody = Schema.decodeUnknownOption(FwaiGatewayErrorBody);

export const FwaiGatewayOperation = Schema.Literals([
  "login",
  "verifyLogin",
  "refresh",
  "logout",
  "introspect",
  "deviceCode",
  "deviceToken",
  "deviceApprove",
  "usage",
  "subscription",
  "organization",
  "organizationMembers",
  "environmentKeyRegister",
  "accountDeletion",
  "accountDeletionCode",
  "accountDelete",
  "registration",
  "register",
  "passwordForgot",
  "passwordReset",
]);
export type FwaiGatewayOperation = typeof FwaiGatewayOperation.Type;

export class FwaiGatewayError extends Schema.TaggedError<FwaiGatewayError>()("FwaiGatewayError", {
  operation: FwaiGatewayOperation,
  /** HTTP status; absent when the gateway could not be reached. */
  status: Schema.optional(Schema.Number),
  /** The gateway's `error` code, e.g. `invalid_credentials`. */
  code: Schema.optional(Schema.String),
  retryAfterSeconds: Schema.optional(Schema.Number),
  /** Why the account cannot be deleted, with `deletion_blocked`. */
  blockers: Schema.optional(Schema.Array(Schema.String)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (this.status === undefined) return `Could not reach the fwai gateway (${this.operation}).`;
    return `fwai gateway ${this.operation} failed with ${this.status}${
      this.code ? ` (${this.code})` : ""
    }.`;
  }
}

/**
 * True when a refresh was refused for good (revoked, unknown or malformed
 * refresh token) rather than failing in transit. The session cannot recover
 * and the user has to sign in again.
 */
export function isPermanentFwaiRefreshFailure(error: FwaiGatewayError): boolean {
  return (
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

function gatewayUrl(config: FwaiGatewayConfig, path: string): string {
  return new URL(path, config.gatewayUrl).toString();
}

const execute = Effect.fn("fwaiGateway.execute")(function* (
  operation: FwaiGatewayOperation,
  request: HttpClientRequest.HttpClientRequest,
) {
  const client = yield* HttpClient.HttpClient;
  return yield* client.execute(HttpClientRequest.acceptJson(request)).pipe(
    // b3/traceparent are not in the gateway's CORS allow-list; browsers would fail the preflight.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.timeout(GATEWAY_REQUEST_TIMEOUT),
    Effect.mapError((cause) => new FwaiGatewayError({ operation, cause })),
  );
});

const failWithResponse = Effect.fn("fwaiGateway.failWithResponse")(function* (
  operation: FwaiGatewayOperation,
  response: HttpClientResponse.HttpClientResponse,
) {
  const body = yield* response.json.pipe(Effect.option);
  const decoded = Option.flatMap(body, decodeErrorBody);
  return yield* new FwaiGatewayError({
    operation,
    status: response.status,
    ...(Option.isSome(decoded)
      ? {
          code: decoded.value.error,
          ...(decoded.value.retry_after === undefined
            ? {}
            : { retryAfterSeconds: decoded.value.retry_after }),
          ...(decoded.value.blockers === undefined ? {} : { blockers: decoded.value.blockers }),
        }
      : {}),
  });
});

const decodeBody = <S extends Schema.Top>(
  operation: FwaiGatewayOperation,
  response: HttpClientResponse.HttpClientResponse,
  schema: S,
) =>
  response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.mapError((cause) => new FwaiGatewayError({ operation, status: response.status, cause })),
  ) as Effect.Effect<S["Type"], FwaiGatewayError, S["DecodingServices"]>;

const isOk = (response: HttpClientResponse.HttpClientResponse) =>
  response.status >= 200 && response.status < 300;

export type FwaiLoginResult =
  | { readonly _tag: "Session"; readonly session: FwaiGatewayLoginResponse }
  | { readonly _tag: "EmailCodeRequired"; readonly challenge: FwaiGatewayLoginChallenge };

/** `POST /v1/auth/login`. `username` may also be the account's email address. */
export const login = Effect.fn("fwaiGateway.login")(function* (
  config: FwaiGatewayConfig,
  input: { readonly username: string; readonly password: string; readonly device: FwaiDeviceInfo },
) {
  const response = yield* execute(
    "login",
    HttpClientRequest.post(gatewayUrl(config, "/v1/auth/login")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        username: input.username,
        password: input.password,
        device_name: input.device.deviceName,
        platform: input.device.platform,
        app_version: input.device.appVersion,
        client_id: config.clientId,
      }),
    ),
  );
  if (isOk(response)) {
    const session = yield* decodeBody("login", response, FwaiGatewayLoginResponse);
    return { _tag: "Session", session } satisfies FwaiLoginResult as FwaiLoginResult;
  }
  if (response.status === 409) {
    const challenge = yield* decodeBody("login", response, FwaiGatewayLoginChallenge);
    return { _tag: "EmailCodeRequired", challenge } satisfies FwaiLoginResult as FwaiLoginResult;
  }
  return yield* failWithResponse("login", response);
});

/** `POST /v1/auth/login/verify`: second step of a two-step login. */
export const verifyLogin = Effect.fn("fwaiGateway.verifyLogin")(function* (
  config: FwaiGatewayConfig,
  input: { readonly challengeId: string; readonly code: string },
) {
  const response = yield* execute(
    "verifyLogin",
    HttpClientRequest.post(gatewayUrl(config, "/v1/auth/login/verify")).pipe(
      HttpClientRequest.bodyJsonUnsafe({ challenge_id: input.challengeId, code: input.code }),
    ),
  );
  if (isOk(response)) return yield* decodeBody("verifyLogin", response, FwaiGatewayLoginResponse);
  return yield* failWithResponse("verifyLogin", response);
});

/** `GET /v1/auth/registration`: whether sign-up takes an invite or referral code. */
export const FwaiGatewayRegistration = Schema.Struct({
  invite_code_required: Schema.Boolean,
  referral_codes_enabled: Schema.Boolean,
});
export type FwaiGatewayRegistration = typeof FwaiGatewayRegistration.Type;

export const getRegistration = Effect.fn("fwaiGateway.getRegistration")(function* (
  config: FwaiGatewayConfig,
) {
  const response = yield* execute(
    "registration",
    HttpClientRequest.get(gatewayUrl(config, "/v1/auth/registration")),
  );
  if (isOk(response)) return yield* decodeBody("registration", response, FwaiGatewayRegistration);
  return yield* failWithResponse("registration", response);
});

export interface FwaiRegisterInput {
  readonly username: string;
  readonly email: string;
  readonly password: string;
  /** An administrator's invite code or a user's referral code; left out when empty. */
  readonly inviteCode?: string;
  readonly device: FwaiDeviceInfo;
}

/**
 * `POST /v1/auth/register`. Returns the new session's access token, or null when the account was
 * created but the session in the answer could not be read.
 */
export const register = Effect.fn("fwaiGateway.register")(function* (
  config: FwaiGatewayConfig,
  input: FwaiRegisterInput,
) {
  const response = yield* execute(
    "register",
    HttpClientRequest.post(gatewayUrl(config, "/v1/auth/register")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        username: input.username,
        email: input.email,
        password: input.password,
        ...(input.inviteCode ? { invite_code: input.inviteCode } : {}),
        device_name: input.device.deviceName,
        platform: input.device.platform,
        app_version: input.device.appVersion,
        client_id: config.clientId,
      }),
    ),
  );
  if (!isOk(response)) return yield* failWithResponse("register", response);
  const session = yield* decodeBody("register", response, FwaiGatewayLoginResponse).pipe(
    Effect.option,
  );
  return { accessToken: Option.getOrNull(session)?.access_token ?? null };
});

/**
 * `POST /v1/auth/password/forgot`: mails a reset code. The gateway answers 202 whether or not an
 * account uses the address, so the answer never says which.
 */
export const forgotPassword = Effect.fn("fwaiGateway.forgotPassword")(function* (
  config: FwaiGatewayConfig,
  email: string,
) {
  const response = yield* execute(
    "passwordForgot",
    HttpClientRequest.post(gatewayUrl(config, "/v1/auth/password/forgot")).pipe(
      HttpClientRequest.bodyJsonUnsafe({ email }),
    ),
  );
  if (isOk(response)) {
    yield* Effect.ignore(response.text);
    return;
  }
  return yield* failWithResponse("passwordForgot", response);
});

/** `POST /v1/auth/password/reset`: sets the new password with the mailed code; revokes every session. */
export const resetPassword = Effect.fn("fwaiGateway.resetPassword")(function* (
  config: FwaiGatewayConfig,
  input: { readonly email: string; readonly code: string; readonly newPassword: string },
) {
  const response = yield* execute(
    "passwordReset",
    HttpClientRequest.post(gatewayUrl(config, "/v1/auth/password/reset")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        email: input.email,
        code: input.code,
        new_password: input.newPassword,
      }),
    ),
  );
  if (isOk(response)) {
    yield* Effect.ignore(response.text);
    return;
  }
  return yield* failWithResponse("passwordReset", response);
});

/** `POST /oauth/token` refresh grant. The refresh token rotates: store the new one. */
export const refresh = Effect.fn("fwaiGateway.refresh")(function* (
  config: FwaiGatewayConfig,
  refreshToken: string,
) {
  const response = yield* execute(
    "refresh",
    HttpClientRequest.post(gatewayUrl(config, "/oauth/token")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    ),
  );
  if (isOk(response)) return yield* decodeBody("refresh", response, FwaiGatewayTokenResponse);
  return yield* failWithResponse("refresh", response);
});

/** `POST /v1/account/logout`: revokes this installation's session on the gateway. */
export const logout = Effect.fn("fwaiGateway.logout")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
) {
  const response = yield* execute(
    "logout",
    HttpClientRequest.post(gatewayUrl(config, "/v1/account/logout")).pipe(
      HttpClientRequest.bearerToken(accessToken),
    ),
  );
  if (isOk(response)) {
    yield* Effect.ignore(response.text);
    return;
  }
  return yield* failWithResponse("logout", response);
});

/**
 * llm_gateway#808. Blockers today: `org_owner_with_members`, `balance_remaining`,
 * `enterprise_licence`; kept as strings so a reason added later still reaches the client.
 */
export const FwaiGatewayAccountDeletion = Schema.Struct({
  eligible: Schema.Boolean,
  blockers: Schema.Array(Schema.String),
});
export type FwaiGatewayAccountDeletion = typeof FwaiGatewayAccountDeletion.Type;

/** `GET /v1/account/deletion`: whether the account may be deleted, and what stops it. */
export const getAccountDeletion = Effect.fn("fwaiGateway.getAccountDeletion")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
) {
  const response = yield* execute(
    "accountDeletion",
    HttpClientRequest.get(gatewayUrl(config, "/v1/account/deletion")).pipe(
      HttpClientRequest.bearerToken(accessToken),
    ),
  );
  if (isOk(response)) {
    return yield* decodeBody("accountDeletion", response, FwaiGatewayAccountDeletion);
  }
  return yield* failWithResponse("accountDeletion", response);
});

/** `POST /v1/account/deletion/code`: mails a deletion code to the account's own address. */
export const sendAccountDeletionCode = Effect.fn("fwaiGateway.sendAccountDeletionCode")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
) {
  const response = yield* execute(
    "accountDeletionCode",
    HttpClientRequest.post(gatewayUrl(config, "/v1/account/deletion/code")).pipe(
      HttpClientRequest.bearerToken(accessToken),
    ),
  );
  if (isOk(response)) {
    yield* Effect.ignore(response.text);
    return;
  }
  return yield* failWithResponse("accountDeletionCode", response);
});

/** `POST /v1/account/delete`: deletes the account for good and revokes every session. */
export const deleteAccount = Effect.fn("fwaiGateway.deleteAccount")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
  code: string,
) {
  const response = yield* execute(
    "accountDelete",
    HttpClientRequest.post(gatewayUrl(config, "/v1/account/delete")).pipe(
      HttpClientRequest.bearerToken(accessToken),
      HttpClientRequest.bodyJsonUnsafe({ code }),
    ),
  );
  if (isOk(response)) {
    yield* Effect.ignore(response.text);
    return;
  }
  return yield* failWithResponse("accountDelete", response);
});

/** `GET /v1/auth/introspect` (llm_gateway#514). */
export const introspect = Effect.fn("fwaiGateway.introspect")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
) {
  const response = yield* execute(
    "introspect",
    HttpClientRequest.get(gatewayUrl(config, "/v1/auth/introspect")).pipe(
      HttpClientRequest.bearerToken(accessToken),
    ),
  );
  if (isOk(response)) return yield* decodeBody("introspect", response, FwaiGatewayIntrospection);
  return yield* failWithResponse("introspect", response);
});

/**
 * `POST /v1/oauth/device/approve`: a signed-in client approves a device code for its own account,
 * so an environment it controls gets a session without a second sign-in.
 */
export const approveDeviceCode = Effect.fn("fwaiGateway.approveDeviceCode")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
  userCode: string,
) {
  const response = yield* execute(
    "deviceApprove",
    HttpClientRequest.post(gatewayUrl(config, "/v1/oauth/device/approve")).pipe(
      HttpClientRequest.bearerToken(accessToken),
      HttpClientRequest.bodyJsonUnsafe({ user_code: userCode, approve: true }),
    ),
  );
  if (isOk(response)) {
    yield* Effect.ignore(response.text);
    return;
  }
  return yield* failWithResponse("deviceApprove", response);
});

const FwaiGatewayUsageWindow = Schema.NullOr(
  Schema.Struct({ utilization: Schema.Number, resets_at: Schema.optional(Schema.String) }),
);
/** `GET /api/oauth/usage`: the account's quota use, 0-100 per window; null without a plan. */
export const FwaiGatewayUsage = Schema.Struct({
  five_hour: Schema.optional(FwaiGatewayUsageWindow),
  seven_day: Schema.optional(FwaiGatewayUsageWindow),
});
export type FwaiGatewayUsage = typeof FwaiGatewayUsage.Type;

/** `GET /v1/subscription`; only the fields fwai shows. */
export const FwaiGatewaySubscription = Schema.Struct({
  subscription: Schema.Struct({
    active: Schema.Boolean,
    tier: Schema.optional(Schema.String),
    label: Schema.optional(Schema.String),
    valid_until: Schema.optional(Schema.String),
  }),
});
export type FwaiGatewaySubscription = typeof FwaiGatewaySubscription.Type;

export const getUsage = Effect.fn("fwaiGateway.getUsage")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
) {
  const response = yield* execute(
    "usage",
    HttpClientRequest.get(gatewayUrl(config, "/api/oauth/usage")).pipe(
      HttpClientRequest.bearerToken(accessToken),
    ),
  );
  if (isOk(response)) return yield* decodeBody("usage", response, FwaiGatewayUsage);
  return yield* failWithResponse("usage", response);
});

export const getSubscription = Effect.fn("fwaiGateway.getSubscription")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
) {
  const response = yield* execute(
    "subscription",
    HttpClientRequest.get(gatewayUrl(config, "/v1/subscription")).pipe(
      HttpClientRequest.bearerToken(accessToken),
    ),
  );
  if (isOk(response)) return yield* decodeBody("subscription", response, FwaiGatewaySubscription);
  return yield* failWithResponse("subscription", response);
});

/** `GET /v1/me/organization`, with the user's fwai access token. */
export const getOrganization = Effect.fn("fwaiGateway.getOrganization")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
) {
  const response = yield* execute(
    "organization",
    HttpClientRequest.get(gatewayUrl(config, "/v1/me/organization")).pipe(
      HttpClientRequest.bearerToken(accessToken),
    ),
  );
  if (isOk(response)) {
    return yield* decodeBody("organization", response, FwaiGatewayOrganizationResponse);
  }
  return yield* failWithResponse("organization", response);
});

export interface FwaiOrganizationMembersQuery {
  /** Case-insensitive username prefix. */
  readonly q?: string;
  readonly projectId?: string;
  /** Resolves these user ids to usernames; ids outside the organization are left out. */
  readonly ids?: ReadonlyArray<string>;
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * `GET /v1/me/organization/members`. Fails with `404 not_org_member` outside an organization,
 * `404 project_not_found`, and `400 invalid_ids | invalid_limit | invalid_cursor`.
 */
export const listOrganizationMembers = Effect.fn("fwaiGateway.listOrganizationMembers")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
  query: FwaiOrganizationMembersQuery,
) {
  const url = new URL("/v1/me/organization/members", config.gatewayUrl);
  if (query.q) url.searchParams.set("q", query.q);
  if (query.projectId) url.searchParams.set("project_id", query.projectId);
  if (query.ids !== undefined) url.searchParams.set("ids", query.ids.join(","));
  if (query.limit !== undefined) url.searchParams.set("limit", String(query.limit));
  if (query.cursor) url.searchParams.set("cursor", query.cursor);
  const response = yield* execute(
    "organizationMembers",
    HttpClientRequest.get(url.toString()).pipe(HttpClientRequest.bearerToken(accessToken)),
  );
  if (isOk(response)) {
    return yield* decodeBody(
      "organizationMembers",
      response,
      FwaiGatewayOrganizationMembersResponse,
    );
  }
  return yield* failWithResponse("organizationMembers", response);
});

/**
 * The request header that marks a model request as sent by fwai code (llm_gateway#760). It is
 * only sent to these gateway origins and the configured one, never to a provider's own API.
 */
export const FWAI_ATTESTATION_HEADER = "X-FWAI-Attestation";
const FWAI_ATTESTATION_ORIGINS = [
  "https://api.fwai.space",
  "https://api-staging.fwai.space",
  "https://api.fwaii.com",
  "https://api-staging.fwaii.com",
];

/** fwai.space gateway origins and the fwaii.com ones that now serve the same gateway. */
const FWAI_RENAMED_GATEWAY_ORIGINS: Readonly<Record<string, string>> = {
  "https://api.fwai.space": "https://api.fwaii.com",
  "https://api-staging.fwai.space": "https://api-staging.fwaii.com",
};

/**
 * Whether two gateway URLs are one gateway, so a session stored under the old domain survives
 * the default moving to fwaii.com. An invalid URL matches nothing.
 */
export function isSameFwaiGateway(a: string, b: string): boolean {
  const canonical = (url: string) => {
    const origin = normalizeFwaiGatewayUrl(url);
    return origin === null ? null : (FWAI_RENAMED_GATEWAY_ORIGINS[origin] ?? origin);
  };
  const left = canonical(a);
  return left !== null && left === canonical(b);
}

export function isFwaiGatewayOrigin(
  url: string | undefined | null,
  configuredGatewayUrl: string | null,
): boolean {
  const origin = normalizeFwaiGatewayUrl(url);
  if (origin === null) return false;
  return (
    FWAI_ATTESTATION_ORIGINS.includes(origin) ||
    (configuredGatewayUrl !== null && origin === normalizeFwaiGatewayUrl(configuredGatewayUrl))
  );
}

export interface FwaiEnvironmentKeyRegistration {
  readonly environmentId: string;
  /** Raw 32-byte Ed25519 public key, base64url without padding. */
  readonly publicKey: string;
  readonly name: string;
}

const FwaiEnvironmentKeyRegistered = Schema.Struct({
  kid: Schema.String,
  environment_id: Schema.String,
  expires_at: Schema.String,
  status: Schema.String,
});

export type FwaiEnvironmentKeyRegisterResult =
  | { readonly _tag: "Registered"; readonly kid: string; readonly expiresAt: string }
  /** Revoked, expired or registered elsewhere: the environment needs a new key. */
  | { readonly _tag: "KeyRejected"; readonly code: "key_revoked" | "key_in_use" }
  /** Accepted but not current (an old key still in its grace period): not a registration. */
  | { readonly _tag: "NotCurrent"; readonly status: string }
  /** `403 sign_in_again`: an account session from before device approval existed. */
  | { readonly _tag: "SignInAgain" };

/**
 * `POST /v1/me/fwai/environments` with an interactive account session: registers an
 * environment's attestation key. Idempotent for the same key; a new key supersedes the old one.
 * `409 key_revoked` / `key_in_use` and a non-current 200 are results; anything else fails.
 */
export const registerEnvironmentKey = Effect.fn("fwaiGateway.registerEnvironmentKey")(function* (
  config: FwaiGatewayConfig,
  accessToken: string,
  registration: FwaiEnvironmentKeyRegistration,
) {
  const response = yield* execute(
    "environmentKeyRegister",
    HttpClientRequest.post(gatewayUrl(config, "/v1/me/fwai/environments")).pipe(
      HttpClientRequest.bearerToken(accessToken),
      HttpClientRequest.bodyJsonUnsafe({
        environment_id: registration.environmentId,
        public_key: registration.publicKey,
        name: registration.name,
      }),
    ),
  );
  if (isOk(response)) {
    const body = yield* decodeBody(
      "environmentKeyRegister",
      response,
      FwaiEnvironmentKeyRegistered,
    );
    return (body.status === "current"
      ? { _tag: "Registered", kid: body.kid, expiresAt: body.expires_at }
      : {
          _tag: "NotCurrent",
          status: body.status,
        }) satisfies FwaiEnvironmentKeyRegisterResult as FwaiEnvironmentKeyRegisterResult;
  }
  const failure = yield* failWithResponse("environmentKeyRegister", response).pipe(Effect.flip);
  if (failure.status === 409 && (failure.code === "key_revoked" || failure.code === "key_in_use")) {
    return {
      _tag: "KeyRejected",
      code: failure.code,
    } satisfies FwaiEnvironmentKeyRegisterResult as FwaiEnvironmentKeyRegisterResult;
  }
  if (failure.status === 403 && failure.code === "sign_in_again") {
    return {
      _tag: "SignInAgain",
    } satisfies FwaiEnvironmentKeyRegisterResult as FwaiEnvironmentKeyRegisterResult;
  }
  return yield* failure;
});

/** True when the presented token belongs to an active user with fwai access. */
export function introspectionAllowsFwai(result: FwaiGatewayIntrospection): boolean {
  return result.active && result.fwai_access.allowed && Boolean(result.sub);
}

/** An active account with fwai access whose administrator granted it a cloud environment. */
export function introspectionAllowsCloudEnvironment(result: FwaiGatewayIntrospection): boolean {
  return result.active && result.fwai_access.allowed && result.fwai_cloud_environment === true;
}

/** `POST /oauth/device/code` (RFC 8628, llm_gateway#515). */
export const requestDeviceCode = Effect.fn("fwaiGateway.requestDeviceCode")(function* (
  config: FwaiGatewayConfig,
  device: FwaiDeviceInfo,
) {
  const response = yield* execute(
    "deviceCode",
    HttpClientRequest.post(gatewayUrl(config, "/oauth/device/code")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        client_id: config.clientId,
        device_name: device.deviceName,
        platform: device.platform,
        app_version: device.appVersion,
      }),
    ),
  );
  if (isOk(response)) return yield* decodeBody("deviceCode", response, FwaiGatewayDeviceCode);
  return yield* failWithResponse("deviceCode", response);
});

export type FwaiDeviceTokenPoll =
  | { readonly _tag: "Token"; readonly token: FwaiGatewayTokenResponse }
  | { readonly _tag: "Pending" }
  | { readonly _tag: "SlowDown" };

/**
 * One poll of `/oauth/token` with the device-code grant. Pending and slow_down
 * are results; `access_denied`, `expired_token` and anything else fail with the
 * gateway's code. The caller owns the interval.
 */
export const pollDeviceToken = Effect.fn("fwaiGateway.pollDeviceToken")(function* (
  config: FwaiGatewayConfig,
  deviceCode: string,
) {
  const response = yield* execute(
    "deviceToken",
    HttpClientRequest.post(gatewayUrl(config, "/oauth/token")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        grant_type: FWAI_DEVICE_CODE_GRANT_TYPE,
        device_code: deviceCode,
        client_id: config.clientId,
      }),
    ),
  );
  if (isOk(response)) {
    const token = yield* decodeBody("deviceToken", response, FwaiGatewayTokenResponse);
    return { _tag: "Token", token } satisfies FwaiDeviceTokenPoll as FwaiDeviceTokenPoll;
  }
  const failure = yield* failWithResponse("deviceToken", response).pipe(Effect.flip);
  switch (failure.code) {
    case "authorization_pending":
      return { _tag: "Pending" } satisfies FwaiDeviceTokenPoll as FwaiDeviceTokenPoll;
    case "slow_down":
      return { _tag: "SlowDown" } satisfies FwaiDeviceTokenPoll as FwaiDeviceTokenPoll;
    default:
      return yield* failure;
  }
});

/** A short, user-facing explanation of a failed sign-in step. */
export function describeFwaiSignInError(error: FwaiGatewayError): string {
  if (error.status === undefined) return "Could not reach the fwai account server. Try again.";
  switch (error.code) {
    case "invalid_credentials":
      return "Incorrect username or password.";
    case "missing_required_fields":
      return "Enter your username and password.";
    case "account_disabled":
      return "This account is disabled.";
    case "account_deleted":
      return "This account has been deleted.";
    case "too_many_attempts":
      return error.operation === "verifyLogin"
        ? "Too many incorrect codes. Sign in again."
        : error.retryAfterSeconds === undefined
          ? "Too many attempts. Try again later."
          : `Too many attempts. Try again in ${error.retryAfterSeconds} seconds.`;
    case "invalid_code":
      return "Incorrect code.";
    case "code_expired":
    case "challenge_expired":
      return "The code expired. Sign in again.";
    case "invalid_challenge":
      return "This sign-in expired. Sign in again.";
    case "unknown_client":
      return "The fwai account server does not accept this app yet.";
    default:
      return error.status >= 500
        ? "The fwai account server had a problem. Try again."
        : "Sign-in failed. Try again.";
  }
}

/** A short, user-facing explanation of a failed sign-up. */
export function describeFwaiRegisterError(error: FwaiGatewayError): string {
  if (error.status === undefined) return "Could not reach the fwai account server. Try again.";
  switch (error.code) {
    case "missing_required_fields":
      return "Fill in every field.";
    case "invalid_username":
      return "Usernames cannot contain @.";
    case "invalid_email":
      return "Enter a valid email address.";
    case "invite_code_required":
      return "An invite code is required to sign up.";
    case "invalid_invite_code":
      return "This invite code is not valid.";
    case "email_already_exists":
      return "An account with this email already exists. Sign in instead.";
    case "username_already_exists":
      return "This username is taken.";
    case "registration_closed":
      return "Sign-up is closed right now.";
    case "too_many_attempts":
      return error.retryAfterSeconds === undefined
        ? "Too many attempts. Try again later."
        : `Too many attempts. Try again in ${error.retryAfterSeconds} seconds.`;
    case "unknown_client":
    case "unauthorized_client":
      return "The fwai account server does not accept this app yet.";
    default:
      return error.status >= 500
        ? "The fwai account server had a problem. Try again."
        : "Could not create the account. Try again.";
  }
}

/** A short, user-facing explanation of a failed password-reset step. */
export function describeFwaiPasswordResetError(error: FwaiGatewayError): string {
  if (error.status === undefined) return "Could not reach the fwai account server. Try again.";
  switch (error.code) {
    case "invalid_request":
      return "Fill in every field.";
    case "weak_password":
      return "Use at least 8 characters for the password.";
    case "invalid_code":
      return "Incorrect code.";
    case "code_expired":
      return "The code expired. Send a new code.";
    case "too_many_attempts":
      return error.operation === "passwordReset"
        ? "Too many incorrect codes. Send a new code."
        : error.retryAfterSeconds === undefined
          ? "Too many attempts. Try again later."
          : `Too many attempts. Try again in ${error.retryAfterSeconds} seconds.`;
    default:
      return error.status >= 500
        ? "The fwai account server had a problem. Try again."
        : "Could not reset the password. Try again.";
  }
}

export interface FwaiPlanSummary {
  readonly planLabel: string | null;
  readonly fiveHourPercent: number | null;
  readonly weeklyPercent: number | null;
  readonly fiveHourResetsAt: string | null;
  readonly weeklyResetsAt: string | null;
}

/** An account's plan and quota use from `GET /v1/subscription` and `GET /api/oauth/usage`. */
export function fwaiPlanSummary(
  subscription: FwaiGatewaySubscription | null,
  usage: FwaiGatewayUsage | null,
): FwaiPlanSummary {
  const plan = subscription?.subscription ?? null;
  return {
    planLabel: plan?.active ? (plan.label ?? plan.tier ?? null) : null,
    fiveHourPercent: usage?.five_hour?.utilization ?? null,
    weeklyPercent: usage?.seven_day?.utilization ?? null,
    fiveHourResetsAt: usage?.five_hour?.resets_at ?? null,
    weeklyResetsAt: usage?.seven_day?.resets_at ?? null,
  };
}

/** The id `X-FWAI-Project` takes to draw on the member's own plans instead of a project. */
export const FWAI_PERSONAL_QUOTA_ID = "personal";

export interface FwaiQuotaProject {
  readonly id: string;
  /** `personal` is the member's own plans (id `FWAI_PERSONAL_QUOTA_ID`); show `quotaProjectName`. */
  readonly kind: "project" | "personal";
  readonly name: string;
  /** False when the account has no allowance here; the gateway would refuse its requests. */
  readonly usable: boolean;
  readonly fiveHourPercent: number | null;
  readonly weeklyPercent: number | null;
  /** A window is spent to its cap: requests are refused until it resets. */
  readonly exhausted: boolean;
}

export interface FwaiOrganizationQuota {
  readonly organizationName: string;
  /** What the account's requests draw on when they name nothing: a project, or `personal`. */
  readonly currentProjectId: string | null;
  /** The organization projects, then the personal plan when the account has one or uses it. */
  readonly projects: ReadonlyArray<FwaiQuotaProject>;
  /**
   * The personal plan even when `projects` leaves it out; without the gateway's `personal` (older
   * gateways) it reads as unusable, so a saved or current choice of it still shows.
   */
  readonly personal: FwaiQuotaProject;
}

type GatewayWindow = {
  readonly used_percent: number;
  readonly exhausted?: boolean | undefined;
} | null;

const quotaWindows = (windows: {
  readonly five_hour?: GatewayWindow | undefined;
  readonly week?: GatewayWindow | undefined;
}) => ({
  fiveHourPercent: windows.five_hour?.used_percent ?? null,
  weeklyPercent: windows.week?.used_percent ?? null,
  exhausted: windows.five_hour?.exhausted === true || windows.week?.exhausted === true,
});

/** The quota view of `GET /v1/me/organization`; null outside an organization. */
export function organizationQuotaFromResponse(
  response: FwaiGatewayOrganizationResponse,
): FwaiOrganizationQuota | null {
  if (response.organization === null) return null;
  const projects: FwaiQuotaProject[] = response.projects
    // An owner sees every project; requests may only name the ones they are in.
    .filter((project) => project.member !== false)
    .map((project) => ({
      id: project.id,
      kind: "project",
      name: project.name,
      usable: project.has_allowance !== false,
      ...quotaWindows(project),
    }));
  const usesPersonal =
    response.effective_source === FWAI_PERSONAL_QUOTA_ID ||
    response.current_source === FWAI_PERSONAL_QUOTA_ID;
  const personal: FwaiQuotaProject = {
    id: FWAI_PERSONAL_QUOTA_ID,
    kind: "personal",
    name: "Personal plan",
    usable: response.personal?.has_allowance === true,
    ...quotaWindows(response.personal ?? {}),
  };
  return {
    organizationName: response.organization.name,
    currentProjectId:
      response.effective_source === FWAI_PERSONAL_QUOTA_ID
        ? FWAI_PERSONAL_QUOTA_ID
        : (response.current_project_id ?? null),
    projects: personal.usable || usesPersonal ? [...projects, personal] : projects,
    personal,
  };
}
