// fwai: upstream secret providers (1Password) stay off on the server, not only in the UI. The
// settings schema and the driver/definition lists stay whole, so settings.json still decodes.
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  EnvironmentAuthorizationError,
  WS_METHODS,
} from "@t3tools/contracts";
import type { SecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { FWAI_SECRET_PROVIDERS } from "./fwaiFeatures.ts";

export const SECRET_PROVIDERS_NOT_ENABLED_MESSAGE =
  "Secret providers (1Password) are not enabled in fwai. Keep secrets in the vault instead.";

/** The drivers the secret resolver may run: none while secret providers are off. */
export const fwaiSecretProviderDrivers = (
  drivers: ReadonlyArray<SecretProviderDriver>,
): ReadonlyArray<SecretProviderDriver> => (FWAI_SECRET_PROVIDERS ? drivers : []);

/** Whether the server accepts a secret provider reference as a secret request answer. */
export const FWAI_SECRET_REQUEST_REFERENCES = FWAI_SECRET_PROVIDERS;

/** `T3CODE_FEATURE_FLAGS=secret_providers` cannot turn the provider UI back on. */
const withoutSecretProviderFlag = (
  flags: FeatureFlags.FeatureFlagValues,
): FeatureFlags.FeatureFlagValues =>
  FWAI_SECRET_PROVIDERS || !flags.secretProviders ? flags : { ...flags, secretProviders: false };

/** `flags` with the secret provider flag held off. */
export const withFeatureFlags = <E, R>(
  flags: Layer.Layer<FeatureFlags.FeatureFlags, E, R>,
): Layer.Layer<FeatureFlags.FeatureFlags, E, R> =>
  Layer.effect(
    FeatureFlags.FeatureFlags,
    Effect.gen(function* () {
      return withoutSecretProviderFlag(yield* FeatureFlags.FeatureFlags);
    }),
  ).pipe(Layer.provide(flags));

const isReferenceAnswer = Schema.is(
  Schema.Struct({ answer: Schema.Struct({ type: Schema.Literal("reference") }) }),
);
const isSecretProvidersPatch = Schema.is(
  Schema.Struct({
    patch: Schema.Struct({ secretProviders: Schema.Record(Schema.String, Schema.Unknown) }),
  }),
);

/** The scope a call needs if it would use a secret provider; removing one stays allowed. */
const secretProviderCallScope = (
  method: string,
  payload: unknown,
): AuthEnvironmentScope | undefined => {
  switch (method) {
    case WS_METHODS.serverCheckSecretSource:
      return AuthSettingsWriteScope;
    case WS_METHODS.secretsAnswerRequest:
      return isReferenceAnswer(payload) ? AuthProvidersManageScope : undefined;
    case WS_METHODS.serverUpdateSettings:
      return isSecretProvidersPatch(payload) &&
        Object.values(payload.patch.secretProviders).some((entry) => entry !== null)
        ? AuthSettingsWriteScope
        : undefined;
    default:
      return undefined;
  }
};

/** Refuses a call that would read or add a secret provider; each declares the error. */
export const refuseSecretProviderRpc = (
  method: string,
  payload: unknown,
): Effect.Effect<void, EnvironmentAuthorizationError> => {
  const requiredScope = FWAI_SECRET_PROVIDERS
    ? undefined
    : secretProviderCallScope(method, payload);
  return requiredScope === undefined
    ? Effect.void
    : Effect.fail(
        new EnvironmentAuthorizationError({
          message: SECRET_PROVIDERS_NOT_ENABLED_MESSAGE,
          requiredScope,
        }),
      );
};
