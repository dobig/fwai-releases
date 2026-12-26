// fwai: Claude text generation for untrusted content. It runs like a review investigation
// (`--setting-sources ""`, only the user's settings and deny rules passed in a file) with no
// tools, and attachments off in both the process env and the flag settings, so `@path` in the
// prompt is never read. With routing on, the gateway and its attestation header are signed in.
import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";

import { attestClaudeSdkSettings } from "../../fwaiGateway/claudeAttestation.ts";
import {
  claudeGatewaySettings,
  withFwaiGatewayOverLaunchSettings,
  withFwaiGatewayProject,
} from "../../fwaiGateway/FwaiGatewayRoute.ts";
import { fwaiGatewayProjectFor, isFwaiGatewayRouted } from "../../fwaiGateway/routeEnv.ts";
import { captureGateway } from "./untrustedGateway.ts";

const DISABLE_ATTACHMENTS = { CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" } as const;

export const makeUntrustedClaude = Effect.fn("UntrustedClaude.make")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const gateway = yield* captureGateway;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >();
  const fileSystem = yield* FileSystem.FileSystem;
  const failed = (detail: string) => (cause: unknown) =>
    new TextGenerationError({ operation: "generateUntrustedText", detail, cause });
  const settings = Effect.fn("UntrustedClaude.settings")(function* (
    base: Readonly<Record<string, unknown>>,
  ) {
    const route = isFwaiGatewayRouted(environment) ? yield* gateway.route : Option.none();
    const routed = Option.isSome(route)
      ? withFwaiGatewayOverLaunchSettings<ClaudeSdkSettings>(
          base as ClaudeSdkSettings,
          withFwaiGatewayProject(
            yield* gateway
              .provide(claudeGatewaySettings(route.value))
              .pipe(
                Effect.provide(services),
                Effect.mapError(failed("Could not route Claude through the fwai gateway.")),
              ),
            fwaiGatewayProjectFor(environment, null),
          ),
        )
      : (base as ClaudeSdkSettings);
    const attested = yield* gateway.provide(
      attestClaudeSdkSettings({
        sdkSettings: routed,
        layers: [],
        processEnv: environment,
        claims: {},
      }),
    );
    const signed: Record<string, unknown> = { ...attested.sdkSettings };
    const env = (signed.env ?? {}) as Record<string, unknown>;
    return { ...signed, disableAllHooks: true, env: { ...env, ...DISABLE_ATTACHMENTS } };
  });
  return {
    /** The flag settings, last: routing, attestation, then attachments off. */
    settings,
    /** The settings can hold credentials; a file keeps them out of the process list. */
    flag: (untrusted: boolean | undefined, json: string, otherwise: string) =>
      untrusted
        ? fileSystem
            .makeTempFileScoped({ prefix: "t3code-claude-settings-", suffix: ".json" })
            .pipe(
              Effect.tap((filePath) => fileSystem.writeFileString(filePath, json)),
              Effect.mapError(failed("Failed to write Claude CLI settings.")),
            )
        : Effect.succeed(otherwise),
    environment: { ...environment, ...DISABLE_ATTACHMENTS },
  };
});
