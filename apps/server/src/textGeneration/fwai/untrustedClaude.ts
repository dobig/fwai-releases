// fwai: Claude text generation for untrusted content: no tools, no settings files, and attachments
// off in the process env and the flag settings, so `@path` in the prompt is never read. Runs whose
// requests go to an fwai gateway, ordinary ones included, carry its attestation header.
import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { type ClaudeSettings, TextGenerationError } from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";

import {
  attestClaudeSdkSettings,
  type ClaudeSettingsLayer,
} from "../../fwaiGateway/claudeAttestation.ts";
import {
  claudeGatewaySettings,
  withFwaiGatewayOverLaunchSettings,
  withFwaiGatewayProject,
} from "../../fwaiGateway/FwaiGatewayRoute.ts";
import { fwaiGatewayProjectFor, isFwaiGatewayRouted } from "../../fwaiGateway/routeEnv.ts";
import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";
import { resolveClaudeConfigDirPath } from "../../provider/Drivers/ClaudeSkills.ts";
import { captureGateway } from "./untrustedGateway.ts";

const decodeLayer = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        apiKeyHelper: Schema.optionalKey(Schema.Unknown),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

/** The settings files `claude -p` loads in `cwd`, from highest precedence (local) to lowest. */
const settingsLayers = Effect.fn("ClaudeText.settingsLayers")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = [
    path.join(yield* claudeLocalSettingsDirectory(cwd), ".claude", "settings.local.json"),
    path.join(cwd, ".claude", "settings.local.json"),
    path.join(cwd, ".claude", "settings.json"),
    path.join(yield* resolveClaudeConfigDirPath(config, environment, cwd), "settings.json"),
  ];
  return yield* Effect.forEach(files, (file) =>
    fileSystem.readFileString(file).pipe(
      Effect.flatMap(decodeLayer),
      Effect.orElseSucceed((): ClaudeSettingsLayer => ({})),
    ),
  );
});

const DISABLE_ATTACHMENTS = { CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" } as const;

/** What the settings of one `claude -p` run depend on. */
export interface ClaudeTextRun {
  readonly operation: TextGenerationError["operation"];
  readonly untrusted: boolean | undefined;
  /** An investigation's settings already hold the user's file and go in a file anyway. */
  readonly investigate: unknown;
  readonly cwd: string;
}

export const makeUntrustedClaude = Effect.fn("UntrustedClaude.make")(function* (
  environment: NodeJS.ProcessEnv,
  config: Pick<ClaudeSettings, "homePath">,
) {
  const gateway = yield* captureGateway;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >();
  const fileSystem = yield* FileSystem.FileSystem;
  const failed = (operation: ClaudeTextRun["operation"], detail: string) => (cause: unknown) =>
    new TextGenerationError({ operation, detail, cause });
  /** Settings made here that hold a token or the user's credentials, by object: they go in a file. */
  const inFile = new WeakMap<object, ClaudeTextRun>();
  const isolated = Effect.fn("UntrustedClaude.settings")(function* (
    base: Readonly<Record<string, unknown>>,
    run: ClaudeTextRun,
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
                Effect.mapError(
                  failed(run.operation, "Could not route Claude through the fwai gateway."),
                ),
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
    const withHeader: Record<string, unknown> = { ...attested.sdkSettings };
    const env = (withHeader.env ?? {}) as Record<string, unknown>;
    return { ...withHeader, disableAllHooks: true, env: { ...env, ...DISABLE_ATTACHMENTS } };
  });
  /** An ordinary run's settings, signed when its requests go to an fwai gateway. */
  const signed = Effect.fn("ClaudeText.signed")(function* (
    base: Readonly<Record<string, unknown>>,
    run: ClaudeTextRun,
  ) {
    // A key helper here is the user's own, so the token is not known to be a gateway one.
    if (base.apiKeyHelper !== undefined) return base;
    const attested = yield* gateway.provide(
      attestClaudeSdkSettings({
        sdkSettings: base as ClaudeSdkSettings,
        layers: run.investigate
          ? []
          : yield* settingsLayers(config, environment, run.cwd).pipe(Effect.provide(services)),
        processEnv: environment,
        claims: {},
      }),
    );
    return (attested.sdkSettings ?? base) as Readonly<Record<string, unknown>>;
  });
  return {
    /**
     * The flag settings, last: an untrusted run's are routed, signed and lose attachments; an
     * ordinary run's are signed when its requests go to an fwai gateway.
     */
    settings: Effect.fn("ClaudeText.settings")(function* (
      base: Readonly<Record<string, unknown>>,
      run: ClaudeTextRun,
    ) {
      const settings = run.untrusted ? yield* isolated(base, run) : yield* signed(base, run);
      if (run.untrusted || (!run.investigate && settings !== base)) inFile.set(settings, run);
      return settings;
    }),
    /** The settings can hold credentials; a file keeps them out of the process list. */
    flag: (settings: object, json: string, otherwise: string) => {
      const run = inFile.get(settings);
      return run
        ? fileSystem
            .makeTempFileScoped({ prefix: "t3code-claude-settings-", suffix: ".json" })
            .pipe(
              Effect.tap((filePath) => fileSystem.writeFileString(filePath, json)),
              Effect.mapError(failed(run.operation, "Failed to write Claude CLI settings.")),
            )
        : Effect.succeed(otherwise);
    },
    environment: { ...environment, ...DISABLE_ATTACHMENTS },
  };
});
