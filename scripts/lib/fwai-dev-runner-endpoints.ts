import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Flag } from "effect/cli";

import {
  describeFwaiDevEndpoints,
  FWAI_DEV_STACK_ENV,
  FWAI_DEV_STAGES,
  type FwaiDevStage,
  resolveFwaiDevEndpoints,
} from "./fwai-dev-endpoints.ts";

export type { FwaiDevStage };

// dev-runner.ts imports this before it merges .env into process.env; the shell's own choice
// must not include what .env added.
const launchEnvironment = process.env;
const shellEnvironment = { ...process.env };
const shellEnvironmentOf = (host: NodeJS.ProcessEnv) =>
  host === launchEnvironment ? shellEnvironment : host;

export const fwaiDevRunnerFlags = {
  fwaiStage: Flag.Literals("stage", FWAI_DEV_STAGES).pipe(
    Flag.withDescription(
      "fwai stack to sign in to and relay through (deploy/stages/<stage>.env); none leaves gateway and relay unset, for testing without an account. Without it, the shell, .env.local or .env decide, then a chat or Focus fixture (none), then dev. prod is never a default.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
};

export class FwaiDevEndpointsConfigError extends Schema.TaggedError<FwaiDevEndpointsConfigError>()(
  "FwaiDevEndpointsConfigError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Points the launch's gateway and relay variables at one stack and says which. */
export const applyFwaiDevEndpoints = Effect.fn("dev-runner.applyFwaiDevEndpoints")(function* (
  env: NodeJS.ProcessEnv,
  input: { readonly fwaiStage?: FwaiDevStage | undefined; readonly mode: string },
) {
  const shellEnv = shellEnvironmentOf(yield* HostProcess.Environment);
  const endpoints = yield* Effect.try({
    try: () => resolveFwaiDevEndpoints({ shellEnv, stage: input.fwaiStage }),
    catch: (cause) =>
      new FwaiDevEndpointsConfigError({
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
  delete env[FWAI_DEV_STACK_ENV];
  Object.assign(env, endpoints.env);
  const customFrontendNote =
    input.mode === "dev:web" && endpoints.source === "default"
      ? " (a desktop custom frontend keeps the desktop app's)"
      : "";
  yield* Effect.logInfo(`[dev-runner] ${describeFwaiDevEndpoints(endpoints)}${customFrontendNote}`);
});
