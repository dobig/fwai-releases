import * as FwaiGateway from "@t3tools/shared/fwaiGateway";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Upstream from "../cloud/CliTokenManager.ts";
import { fwaiGatewayConfig } from "./fwaiPublicConfig.ts";

// Drop-in for upstream's CliTokenManager module: callers keep using its service tag and errors.
export { CloudCliTokenManager } from "../cloud/CliTokenManager.ts";

const CLOUD_CLI_OAUTH_TOKEN_SECRET = "cloud-cli-oauth-token";
const CLOUD_CLI_OAUTH_REFRESH_EARLY_MS = Duration.toMillis(Duration.minutes(5));
// RFC 8628 default, used only when the gateway omits the field.
const DEVICE_AUTHORIZATION_DEFAULT_INTERVAL = Duration.seconds(5);
// RFC 8628 §3.5: a slow_down response means "add 5 seconds to the interval".
const DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT = Duration.seconds(5);
// Upstream's token always expires; a gateway token without expiry maps to "never".
const NO_EXPIRY_EPOCH_MS = Number.MAX_SAFE_INTEGER;

// The on-disk format existing fwai installs already hold; do not change it.
// `gatewayUrl` scopes a credential to the gateway that issued it; credentials
// without it (from before fwai accounts) fail to decode and read as signed out.
const StoredToken = Schema.Struct({
  gatewayUrl: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  /** Null when the access token does not expire. */
  expiresAtEpochMs: Schema.NullOr(Schema.Number),
});
type StoredToken = typeof StoredToken.Type;

const StoredTokenJson = Schema.fromJsonString(StoredToken);
const decodeStoredToken = Schema.decodeUnknownOption(StoredTokenJson);
const encodeStoredToken = Schema.encodeEffect(StoredTokenJson);

const toUpstreamToken = (token: StoredToken): Upstream.PersistedToken => ({
  accessToken: token.accessToken,
  refreshToken: token.refreshToken,
  expiresAtEpochMs: token.expiresAtEpochMs ?? NO_EXPIRY_EPOCH_MS,
});

const fromUpstreamToken = (
  config: FwaiGateway.FwaiGatewayConfig,
  token: Upstream.PersistedToken,
): StoredToken => ({
  gatewayUrl: config.gatewayUrl,
  accessToken: token.accessToken,
  refreshToken: token.refreshToken,
  expiresAtEpochMs: token.expiresAtEpochMs >= NO_EXPIRY_EPOCH_MS ? null : token.expiresAtEpochMs,
});

class FwaiCliCredentialRemovalError extends Upstream.CloudCliCredentialRemovalError {
  override get message(): string {
    return "Could not remove the stored fwai Connect CLI credential.";
  }
}

class FwaiCliCredentialRefreshError extends Upstream.CloudCliCredentialRefreshError {
  override get message(): string {
    return this.requiresLogin
      ? "The fwai Connect CLI credential is no longer valid. Run `fwai connect login` to authorize again."
      : "Could not refresh the fwai Connect CLI credential.";
  }
}

class FwaiCliCredentialReadError extends Upstream.CloudCliCredentialReadError {
  override get message(): string {
    return "Could not read the stored fwai Connect CLI credential.";
  }
}

class FwaiCliAuthorizationError extends Upstream.CloudCliAuthorizationError {
  override get message(): string {
    return "Could not authorize the fwai Connect CLI.";
  }
}

class FwaiCliAuthorizationTimeoutError extends Upstream.CloudCliAuthorizationTimeoutError {
  override get message(): string {
    return "Timed out waiting for fwai Connect authorization.";
  }
}

class FwaiCliAuthorizationDeniedError extends Upstream.CloudCliAuthorizationDeniedError {
  override get message(): string {
    return "fwai Connect authorization was denied in the browser.";
  }
}

const isCloudCliTokenManagerError = Schema.is(Upstream.CloudCliTokenManagerError);

const toStoredToken = Effect.fn("fwai.cli_token.to_stored_token")(function* (
  config: FwaiGateway.FwaiGatewayConfig,
  token: FwaiGateway.FwaiGatewayTokenResponse,
) {
  const now = yield* Clock.currentTimeMillis;
  return {
    gatewayUrl: config.gatewayUrl,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAtEpochMs: token.expires_in > 0 ? now + token.expires_in * 1_000 : null,
  } satisfies StoredToken;
});

function formatDeviceAuthorizationPrompt(authorization: FwaiGateway.FwaiGatewayDeviceCode) {
  const minutes = Math.max(1, Math.round(authorization.expires_in / 60));
  return [
    "Sign in to fwai on a device with a browser:",
    `  ${authorization.verification_uri_complete ?? authorization.verification_uri}`,
    "",
    `Confirm this code when asked: ${authorization.user_code}`,
    "",
    `Waiting for approval (expires in ${minutes} min). Press Ctrl+C to cancel.`,
  ].join("\n");
}

const isRetryablePollFailure = (error: FwaiGateway.FwaiGatewayError) =>
  error.status === undefined || error.status >= 500;

const pollDeviceToken = Effect.fn("fwai.cli_token.poll_device_token")(function* (
  config: FwaiGateway.FwaiGatewayConfig,
  deviceCode: string,
  initialInterval: Duration.Duration,
) {
  let interval = initialInterval;
  while (true) {
    yield* Effect.sleep(interval);
    const poll = yield* FwaiGateway.pollDeviceToken(config, deviceCode).pipe(Effect.result);
    if (poll._tag === "Success") {
      if (poll.success._tag === "Token") return poll.success.token;
      if (poll.success._tag === "SlowDown") {
        interval = Duration.sum(interval, DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT);
      }
      continue;
    }
    const failure = poll.failure;
    // Keep polling through outages while the code is valid, backing off per RFC 8628 §3.5.
    if (isRetryablePollFailure(failure)) {
      interval = Duration.sum(interval, DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT);
      continue;
    }
    switch (failure.code) {
      case "access_denied":
        return yield* new FwaiCliAuthorizationDeniedError();
      case "expired_token":
        return yield* new FwaiCliAuthorizationTimeoutError({ cause: failure });
      default:
        return yield* new FwaiCliAuthorizationError({ cause: failure });
    }
  }
});

const deviceAuthorizationLogin = Effect.fn("fwai.cli_token.device_authorization_login")(function* (
  config: FwaiGateway.FwaiGatewayConfig,
) {
  const device: FwaiGateway.FwaiDeviceInfo = {
    deviceName: yield* HostProcess.Hostname,
    platform: yield* HostProcess.Platform,
    appVersion: packageJson.version,
  };
  const authorization = yield* FwaiGateway.requestDeviceCode(config, device);
  yield* Console.log(formatDeviceAuthorizationPrompt(authorization));
  const interval =
    authorization.interval === undefined
      ? DEVICE_AUTHORIZATION_DEFAULT_INTERVAL
      : Duration.seconds(authorization.interval);
  const expiresIn = Duration.seconds(authorization.expires_in);
  const token = yield* pollDeviceToken(config, authorization.device_code, interval).pipe(
    Effect.timeoutOrElse({
      duration: expiresIn,
      orElse: () =>
        Effect.fail(new FwaiCliAuthorizationTimeoutError({ cause: "device code expired" })),
    }),
  );
  return yield* toStoredToken(config, token);
});

// The device token response names no user, so introspection is only used to warn
// early when the account cannot use fwai; the relay enforces the same check.
const reportFwaiAccess = Effect.fn("fwai.cli_token.report_fwai_access")(function* (
  config: FwaiGateway.FwaiGatewayConfig,
  accessToken: string,
) {
  const introspection = yield* FwaiGateway.introspect(config, accessToken).pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("Could not verify fwai access after sign-in.", { cause }),
    ),
    Effect.option,
  );
  if (Option.isSome(introspection) && !FwaiGateway.introspectionAllowsFwai(introspection.value)) {
    yield* Console.warn(
      "This account does not have fwai access yet. The relay will refuse remote access until it is granted.",
    );
  }
});

/**
 * Upstream's CloudCliTokenManager backed by the fwai gateway's device flow instead of
 * Clerk's loopback OAuth, so `get` always signs in headlessly and never asks to switch.
 */
const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const semaphore = yield* Semaphore.make(1);

  const persist = Effect.fn("fwai.cli_token.persist")(function* (token: StoredToken) {
    const encoded = yield* encodeStoredToken(token);
    yield* secrets.set(CLOUD_CLI_OAUTH_TOKEN_SECRET, new TextEncoder().encode(encoded));
    return token;
  });

  const clear = secrets
    .remove(CLOUD_CLI_OAUTH_TOKEN_SECRET)
    .pipe(Effect.mapError((cause) => new FwaiCliCredentialRemovalError({ cause })));

  const read = Effect.fn("fwai.cli_token.read")(function* (config: FwaiGateway.FwaiGatewayConfig) {
    const encoded = yield* secrets.get(CLOUD_CLI_OAUTH_TOKEN_SECRET);
    const token = Option.flatMap(encoded, (value) =>
      decodeStoredToken(new TextDecoder().decode(value)),
    ).pipe(
      Option.filter((token) => FwaiGateway.isSameFwaiGateway(token.gatewayUrl, config.gatewayUrl)),
    );
    if (Option.isNone(token) || token.value.gatewayUrl === config.gatewayUrl) return token;
    // Credentials that never expire are never refreshed, so move one stored under the
    // gateway's old domain now; it must outlive that domain. Callers hold the semaphore.
    const moved = { ...token.value, gatewayUrl: config.gatewayUrl };
    yield* persist(moved).pipe(Effect.ignore);
    return Option.some(moved);
  });

  const refresh = Effect.fn("fwai.cli_token.refresh")(function* (
    config: FwaiGateway.FwaiGatewayConfig,
    token: StoredToken,
  ) {
    const refreshed = yield* FwaiGateway.refresh(config, token.refreshToken).pipe(
      // Upstream derives requiresLogin from the status with the same rule as
      // isPermanentFwaiRefreshFailure, so passing it through keeps both in step.
      Effect.mapError(
        (cause) =>
          new FwaiCliCredentialRefreshError({
            cause,
            ...(cause.status === undefined ? {} : { status: cause.status }),
          }),
      ),
    );
    return yield* toStoredToken(config, refreshed);
  });

  const getExistingNoLock = Effect.fn("fwai.cli_token.get_existing_no_lock")(function* (
    config: FwaiGateway.FwaiGatewayConfig,
  ) {
    const token = yield* read(config);
    if (Option.isNone(token) || token.value.expiresAtEpochMs === null) return token;
    const now = yield* Clock.currentTimeMillis;
    if (token.value.expiresAtEpochMs - CLOUD_CLI_OAUTH_REFRESH_EARLY_MS > now) {
      return token;
    }
    return Option.some(
      // The refresh token rotates on use, so the new one must be stored even if
      // shutdown interrupts us. The gateway request times out on its own.
      yield* refresh(config, token.value).pipe(Effect.flatMap(persist), Effect.uninterruptible),
    );
  });

  const getExisting = semaphore.withPermits(1)(
    Effect.gen(function* () {
      return Option.map(yield* getExistingNoLock(yield* fwaiGatewayConfig), toUpstreamToken);
    }).pipe(
      Effect.mapError((cause) =>
        Upstream.isCloudCliCredentialRefreshError(cause)
          ? cause
          : new FwaiCliCredentialRefreshError({ cause }),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
  );

  const hasCredential = semaphore.withPermits(1)(
    Effect.gen(function* () {
      return Option.isSome(yield* read(yield* fwaiGatewayConfig));
    }).pipe(Effect.mapError((cause) => new FwaiCliCredentialReadError({ cause }))),
  );

  const get = semaphore.withPermits(1)(
    Effect.gen(function* () {
      const config = yield* fwaiGatewayConfig;
      const existing = yield* getExistingNoLock(config).pipe(
        Effect.catch(() =>
          Console.log(
            "The stored fwai Connect credential could not be refreshed; signing in again.",
          ).pipe(Effect.as(Option.none<StoredToken>())),
        ),
      );
      if (Option.isSome(existing)) {
        return { _tag: "Authorized", token: toUpstreamToken(existing.value) } as const;
      }
      const token = yield* persist(yield* deviceAuthorizationLogin(config));
      yield* reportFwaiAccess(config, token.accessToken);
      return { _tag: "Authorized", token: toUpstreamToken(token) } as const;
    }).pipe(
      Effect.mapError((cause) =>
        isCloudCliTokenManagerError(cause) ? cause : new FwaiCliAuthorizationError({ cause }),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
  );

  const store = Effect.fn("fwai.cli_token.store")(function* (token: Upstream.PersistedToken) {
    yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* persist(fromUpstreamToken(yield* fwaiGatewayConfig, token));
      }).pipe(Effect.mapError((cause) => new FwaiCliAuthorizationError({ cause }))),
    );
  });

  return Upstream.CloudCliTokenManager.of({ get, getExisting, hasCredential, store, clear });
});

export const layer = Layer.effect(Upstream.CloudCliTokenManager, make);
