// fwai: Codex text generation for untrusted content. The run gets a private CODEX_HOME holding
// only model and sign-in settings (no AGENTS.md, rules, MCP servers or features), a permission
// profile that reads nothing but Codex itself and the empty cwd, and every tool turned off. The
// sandbox is the main defence and holds with the tools on: the tool flags only add a second wall.
import { type CodexSettings, type ServerProvider, TextGenerationError } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { normalizeCliError } from "@t3tools/provider-core/server/textGenerationUtils";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { codexAttestationConfig } from "../../fwaiGateway/attestationHeaders.ts";
import { codexGatewayLaunchArgs } from "../../fwaiGateway/FwaiGatewayRoute.ts";
import {
  CODEX_GATEWAY_PROVIDER_ID,
  FWAI_GATEWAY_PROJECT_ENV,
  fwaiGatewayProjectFor,
  isFwaiGatewayRouted,
} from "../../fwaiGateway/routeEnv.ts";
import { codexExecLaunchArgs, resolveCodexLaunchArgs } from "../../provider/codexLaunchArgs.ts";
import { codexAppServerEnvironment } from "../../provider/CodexProvider.ts";
import { signCodexExec } from "./signedCodex.ts";
import { type CapturedGateway, captureGateway } from "./untrustedGateway.ts";

const CODEX_UNTRUSTED_MIN_VERSION = "0.179.0";
const OPERATION = "generateUntrustedText";

/** The only config.toml keys an untrusted run keeps: which model, where, and how to sign in. */
const CONFIG_KEYS = new Set([
  "model",
  "model_provider",
  "model_providers",
  "cli_auth_credentials_store",
  "chatgpt_base_url",
  "openai_base_url",
]);

const TOOL_FEATURES = [
  "shell_tool",
  "unified_exec",
  "apps",
  "computer_use",
  "browser_use",
  "view_image",
  "goals",
  "image_generation",
  "code_mode_host",
  // Under a ChatGPT sign-in Codex loads remote plugins, which bring their own tools.
  "plugins",
] as const;
const ENABLE_REFUSED = new Set<string>([
  ...TOOL_FEATURES,
  "connectors",
  "plugins",
  "hooks",
  "codex_hooks",
]);

export const TOOL_DISABLE_ARGS: ReadonlyArray<string> = [
  "--no-subagents",
  ...TOOL_FEATURES.flatMap((feature) => ["--disable", feature]),
  "-c",
  'web_search="disabled"',
];

/** A config.toml (or `<profile>.config.toml`) reduced to `CONFIG_KEYS`. */
export function filterCodexConfigToml(text: string): string {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text) as Record<string, unknown>;
  } catch {
    return "";
  }
  const kept = Object.fromEntries(Object.entries(parsed).filter(([key]) => CONFIG_KEYS.has(key)));
  return stringifyToml(kept);
}

/** `-c` keys an untrusted run never takes from the user: they would widen what it may do. */
const isRefusedConfigKey = (key: string) =>
  key === "sandbox_mode" ||
  key === "default_permissions" ||
  key === "approval_policy" ||
  key === "model_provider" ||
  key === "web_search" ||
  /^(?:permissions|mcp_servers|features|tools|profiles)(?:\.|$)/u.test(key) ||
  key.startsWith(`model_providers.${CODEX_GATEWAY_PROVIDER_ID}`) ||
  key === "model_providers";

/**
 * The user's exec launch arguments with every `-c` in one form (`-c key=value`, key trimmed),
 * sandbox flags gone, keys that widen the run dropped and tool features never re-enabled.
 */
export function normalizeUntrustedExecArgs(args: ReadonlyArray<string>): Array<string> {
  const out: Array<string> = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    let config: string | undefined;
    if (arg === "-c" || arg === "--config") {
      config = args[index + 1];
      index++;
    } else if (arg.startsWith("--config=")) {
      config = arg.slice("--config=".length);
    } else if (arg.startsWith("-c=")) {
      config = arg.slice(3);
    } else if (arg.startsWith("-c") && arg.length > 2 && !arg.startsWith("--")) {
      config = arg.slice(2);
    } else if (arg === "-s" || arg === "--sandbox") {
      index++;
      continue;
    } else if (arg.startsWith("--sandbox=") || arg.startsWith("-s=")) {
      continue;
    } else if (arg === "--enable" || arg === "--disable") {
      const feature = args[index + 1];
      index++;
      if (feature !== undefined && !(arg === "--enable" && ENABLE_REFUSED.has(feature.trim()))) {
        out.push(arg, feature);
      }
      continue;
    } else if (arg.startsWith("--enable=")) {
      if (!ENABLE_REFUSED.has(arg.slice("--enable=".length).trim())) out.push(arg);
      continue;
    } else {
      out.push(arg);
      continue;
    }
    if (config === undefined) continue;
    const separator = config.indexOf("=");
    if (separator <= 0) continue;
    const key = config.slice(0, separator).trim();
    if (key.length === 0 || isRefusedConfigKey(key)) continue;
    out.push("-c", `${key}=${config.slice(separator + 1)}`);
  }
  return out;
}

const tmpRoots = ["/tmp", "/private/tmp"];
const underTmp = (target: string) =>
  tmpRoots.some((root) => target === root || target.startsWith(`${root}/`));

/** The permission profile: Codex's minimal platform set, Codex itself and the empty cwd. */
export function untrustedPermissionArgs(input: {
  readonly profile: string;
  readonly readPaths: ReadonlyArray<string>;
}): Array<string> {
  const entries: Array<readonly [string, "read" | "deny"]> = [
    [":minimal", "read"],
    ...input.readPaths.map((readPath) => [readPath, "read"] as const),
  ];
  // Codex's own temp files must stay readable; otherwise deny the shared temp folders outright.
  if (!input.readPaths.some(underTmp)) {
    entries.push(["/tmp", "deny"], ["/private/tmp", "deny"]);
  }
  const table = entries
    .map(([target, access]) => `${JSON.stringify(target)}=${JSON.stringify(access)}`)
    .join(",");
  return [
    "-c",
    `default_permissions=${JSON.stringify(input.profile)}`,
    "-c",
    'approval_policy="never"',
    "-c",
    `permissions.${input.profile}.filesystem={${table}}`,
  ];
}

/** Codex's install folder: its binary's folder, or the package above a `bin` folder. */
const codexInstallRoot = (path: Path.Path, realBinary: string) => {
  const directory = path.dirname(realBinary);
  return path.basename(directory) === "bin" ? path.dirname(directory) : directory;
};

const findOnPath = Effect.fn("UntrustedCodex.findOnPath")(function* (
  binary: string,
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (binary.includes("/")) return yield* fs.realPath(binary);
  for (const directory of (environment.PATH ?? "").split(":")) {
    if (directory === "") continue;
    const candidate = path.join(directory, binary);
    const found = yield* fs.realPath(candidate).pipe(Effect.option);
    if (Option.isSome(found)) return found.value;
  }
  return yield* fs.realPath(binary);
});

const sourceHome = Effect.fn("UntrustedCodex.sourceHome")(function* (
  config: Pick<CodexSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  if (config.homePath) return expandHomePath(config.homePath, home);
  return environment.CODEX_HOME || path.join(home, ".codex");
});

const profileNames = (args: ReadonlyArray<string>) =>
  args
    .flatMap((arg, index) =>
      arg === "-p" || arg === "--profile"
        ? [args[index + 1] ?? ""]
        : arg.startsWith("--profile=")
          ? [arg.slice("--profile=".length)]
          : arg.startsWith("-p=")
            ? [arg.slice(3)]
            : [],
    )
    .filter((name) => /^[\w.-]+$/u.test(name) && !name.startsWith("."));

const credentialStore = (configText: string): unknown => {
  try {
    return (parseToml(configText) as Record<string, unknown>).cli_auth_credentials_store;
  } catch {
    return undefined;
  }
};

/** Whether this host can run untrusted text on Codex: the CLI is new enough and can sign in. */
export const codexSupportsUntrustedText = Effect.fn("UntrustedCodex.supports")(function* (input: {
  readonly snapshot: Effect.Effect<Pick<ServerProvider, "version" | "installedVersion">>;
  readonly config: Pick<CodexSettings, "homePath">;
  readonly environment: NodeJS.ProcessEnv;
}) {
  if ((yield* HostProcess.Platform) === "win32") return false;
  const snapshot = yield* input.snapshot;
  const version = snapshot.installedVersion ?? snapshot.version;
  if (
    version == null ||
    parseSemver(version) === null ||
    compareSemverVersions(version, CODEX_UNTRUSTED_MIN_VERSION) < 0
  ) {
    return false;
  }
  if (
    isFwaiGatewayRouted(input.environment) ||
    input.environment.OPENAI_API_KEY ||
    input.environment.CODEX_API_KEY
  ) {
    return true;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* sourceHome(input.config, input.environment);
  const configText = yield* fs
    .readFileString(path.join(home, "config.toml"))
    .pipe(Effect.orElseSucceed(() => ""));
  const store = credentialStore(configText);
  // A keyring login is keyed by CODEX_HOME, which a private home does not share.
  if (store !== "keyring" && store !== "auto") return true;
  return yield* fs.exists(path.join(home, "auth.json")).pipe(Effect.orElseSucceed(() => false));
});

export interface UntrustedCodexPlan {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  readonly codexHome: string;
  readonly execArgs: ReadonlyArray<string>;
  readonly mcpListArgs: ReadonlyArray<string>;
  readonly afterLaunchArgs: ReadonlyArray<string>;
}

/** The private CODEX_HOME: filtered settings and a link to auth.json, so a refresh writes it. */
const prepareHome = Effect.fn("UntrustedCodex.prepareHome")(function* (input: {
  readonly source: string;
  readonly target: string;
  readonly profiles: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(input.target, { recursive: true, mode: 0o700 });
  for (const name of [
    "config.toml",
    ...input.profiles.map((profile) => `${profile}.config.toml`),
  ]) {
    const text = yield* fs.readFileString(path.join(input.source, name)).pipe(Effect.option);
    if (Option.isSome(text)) {
      yield* fs.writeFileString(path.join(input.target, name), filterCodexConfigToml(text.value), {
        mode: 0o600,
      });
    }
  }
  const auth = path.join(input.source, "auth.json");
  if (yield* fs.exists(auth).pipe(Effect.orElseSucceed(() => false))) {
    yield* fs.symlink(auth, path.join(input.target, "auth.json"));
  }
});

/**
 * Builds a run: `cwd` is the caller's empty folder, `codexHome` a fresh folder beside it. With
 * routing on, the gateway provider, its attestation header and `model_provider` come in that
 * order around the user's arguments, so neither can be overridden by them.
 */
export const planUntrustedCodex = Effect.fn("UntrustedCodex.plan")(function* (input: {
  readonly config: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly codexHome: string;
  readonly gateway: CapturedGateway;
  readonly profile: string;
  readonly disableTools?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const launchArgs = resolveCodexLaunchArgs(input.config.launchArgs, input.environment);
  const userArgs = normalizeUntrustedExecArgs(codexExecLaunchArgs(launchArgs));
  const profiles = profileNames(userArgs);
  yield* prepareHome({
    source: yield* sourceHome(input.config, input.environment),
    target: input.codexHome,
    profiles,
  });
  const command = yield* findOnPath(input.config.binaryPath || "codex", input.environment);
  const cwdReal = yield* fs.realPath(input.cwd);
  const routed = isFwaiGatewayRouted(input.environment)
    ? yield* input.gateway.route
    : Option.none();
  const gatewayArgs: Array<string> = [];
  if (Option.isSome(routed)) {
    gatewayArgs.push(...tokenizeCliArgs(codexGatewayLaunchArgs(routed.value)));
    const token = yield* input.gateway.sign;
    if (Option.isSome(token)) {
      for (const [key, value] of Object.entries(
        codexAttestationConfig([CODEX_GATEWAY_PROVIDER_ID], token.value),
      )) {
        gatewayArgs.push("-c", `${key}="${value}"`);
      }
    }
  }
  const project = fwaiGatewayProjectFor(input.environment, null);
  const env: NodeJS.ProcessEnv = {
    ...codexAppServerEnvironment(input.environment),
    CODEX_HOME: input.codexHome,
    ...(project === null ? {} : { [FWAI_GATEWAY_PROJECT_ENV]: project }),
  };
  const profileArgs = profiles.flatMap((profile) => ["--profile", profile]);
  return {
    command,
    env,
    codexHome: input.codexHome,
    execArgs: [
      ...gatewayArgs,
      ...userArgs,
      ...(Option.isSome(routed) ? ["-c", `model_provider="${CODEX_GATEWAY_PROVIDER_ID}"`] : []),
      ...untrustedPermissionArgs({
        profile: input.profile,
        readPaths: [codexInstallRoot(path, command), cwdReal],
      }),
    ],
    mcpListArgs: [...gatewayArgs, ...profileArgs],
    afterLaunchArgs: input.disableTools === false ? [] : TOOL_DISABLE_ARGS,
  } satisfies UntrustedCodexPlan;
});

/**
 * The model, reasoning effort and `--thread-source` arguments, resolved by the generator against
 * its model list as for every other operation (an unlisted slug falls back to a listed model).
 */
export interface UntrustedCodexModel {
  readonly model: string;
  readonly reasoningEffort: string;
  readonly source: ReadonlyArray<string>;
}

/** The run's own arguments: the plan's, then the request's model, schema and output file. */
const untrustedCodexArgs = (
  plan: UntrustedCodexPlan,
  request: UntrustedCodexModel & {
    readonly schemaPath: string;
    readonly outputPath: string;
    readonly mcpServersOff: ReadonlyArray<string>;
  },
) => [
  "exec",
  ...plan.execArgs,
  ...plan.afterLaunchArgs,
  ...request.mcpServersOff,
  "--ephemeral",
  ...request.source,
  "--skip-git-repo-check",
  "--model",
  request.model,
  "-c",
  `model_reasoning_effort="${request.reasoningEffort}"`,
  "-c",
  "features.codex_hooks=false",
  "-c",
  "features.hooks=false",
  "--output-schema",
  request.schemaPath,
  "--output-last-message",
  request.outputPath,
  "-",
];

const collect = <E>(operation: string, stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.mkString,
    Effect.mapError((cause) =>
      normalizeCliError("codex", operation, cause, "Failed to collect process output"),
    ),
  );

/** Spawns one planned run and waits for it; the caller reads `outputPath` afterwards. */
export const execUntrustedCodex = Effect.fn("UntrustedCodex.exec")(function* (
  plan: UntrustedCodexPlan,
  input: UntrustedCodexModel & {
    readonly cwd: string;
    readonly prompt: string;
    readonly schemaPath: string;
    readonly outputPath: string;
    readonly enabledMcpServers: ReadonlyArray<string>;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const enabled = input.enabledMcpServers;
  const mcpServersOff = enabled.flatMap((name) =>
    /^[\w-]+$/u.test(name) ? ["-c", `mcp_servers.${name}.enabled=false`] : [],
  );
  if (mcpServersOff.length / 2 !== enabled.length) {
    return yield* new TextGenerationError({
      operation: OPERATION,
      detail: "Codex lists an MCP server that cannot be turned off for this request.",
    });
  }
  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        plan.command,
        untrustedCodexArgs(plan, {
          model: input.model,
          reasoningEffort: input.reasoningEffort,
          source: input.source,
          schemaPath: input.schemaPath,
          outputPath: input.outputPath,
          mcpServersOff,
        }),
        {
          env: plan.env,
          cwd: input.cwd,
          stdin: { stream: Stream.encodeText(Stream.make(input.prompt)) },
          forceKillAfter: "1 second",
        },
      ),
    )
    .pipe(
      Effect.mapError((cause) =>
        normalizeCliError("codex", OPERATION, cause, "Failed to spawn Codex CLI process"),
      ),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collect(OPERATION, child.stdout),
      collect(OPERATION, child.stderr),
      child.exitCode.pipe(
        Effect.mapError((cause) =>
          normalizeCliError("codex", OPERATION, cause, "Failed to read Codex CLI exit code"),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    const detail = stderr.trim() || stdout.trim();
    return yield* new TextGenerationError({
      operation: OPERATION,
      detail: detail
        ? `Codex CLI command failed: ${detail.slice(-2000)}`
        : `Codex CLI command failed with code ${exitCode}.`,
    });
  }
}, Effect.scoped);

/** Runs one untrusted request; the caller reads `outputPath` afterwards. */
const runUntrustedCodex = Effect.fn("UntrustedCodex.run")(function* (
  input: UntrustedCodexModel & {
    readonly config: CodexSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly gateway: CapturedGateway;
    readonly cwd: string;
    readonly prompt: string;
    readonly schemaPath: string;
    readonly outputPath: string;
    readonly listEnabledMcpServers: (input: {
      readonly operation: typeof OPERATION;
      readonly binary: string;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly launchArgs: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<string>, TextGenerationError>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const random = (yield* Random.nextIntBetween(0, 2 ** 31)).toString(16);
  const codexHome = `${input.cwd}-codex-home`;
  yield* Effect.addFinalizer(() => fs.remove(codexHome, { recursive: true }).pipe(Effect.ignore));
  const plan = yield* planUntrustedCodex({
    config: input.config,
    environment: input.environment,
    cwd: input.cwd,
    codexHome,
    gateway: input.gateway,
    profile: `fwai_text_${random}`,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: OPERATION,
          detail: "Could not prepare Codex.",
          cause,
        }),
    ),
  );
  const enabled = yield* input.listEnabledMcpServers({
    operation: OPERATION,
    binary: plan.command,
    cwd: input.cwd,
    env: plan.env,
    launchArgs: plan.mcpListArgs,
  });
  return yield* execUntrustedCodex(plan, {
    cwd: input.cwd,
    prompt: input.prompt,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    source: input.source,
    schemaPath: input.schemaPath,
    outputPath: input.outputPath,
    enabledMcpServers: enabled,
  });
}, Effect.scoped);

type ListEnabledMcpServers = Parameters<typeof runUntrustedCodex>[0]["listEnabledMcpServers"];

/** Bound once per generator; managed runtimes sign in differently and are refused. */
export const makeUntrustedCodex = Effect.fn("UntrustedCodex.make")(function* (
  settings: {
    readonly config: CodexSettings;
    readonly environment: NodeJS.ProcessEnv;
    /** Set for a managed runtime, which signs in differently and is refused. */
    readonly resolveRuntime: unknown;
  },
  listEnabledMcpServers: ListEnabledMcpServers,
) {
  const input = {
    config: settings.config,
    environment: settings.environment,
    managed: settings.resolveRuntime !== undefined,
    listEnabledMcpServers,
  };
  const gateway = yield* captureGateway;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  return {
    /** What an ordinary run adds to sign its requests to an fwai gateway. */
    sign: Effect.fn("CodexText.signRun")(
      function* (
        config: Pick<CodexSettings, "homePath">,
        environment: NodeJS.ProcessEnv,
        launchArgs: ReadonlyArray<string>,
      ) {
        return yield* signCodexExec({
          gateway,
          codexHome: yield* sourceHome(config, environment),
          launchArgs,
          profiles: profileNames(launchArgs),
        });
      },
      (effect) => effect.pipe(Effect.provide(services)),
    ),
    run: (
      request: UntrustedCodexModel & {
        readonly cwd: string;
        readonly prompt: string;
        readonly schemaPath: string;
        readonly outputPath: string;
      },
    ) =>
      input.managed
        ? Effect.fail(
            new TextGenerationError({
              operation: OPERATION,
              detail: "Managed Codex cannot generate text without tools.",
            }),
          )
        : gateway.provide(
            runUntrustedCodex({ ...input, ...request, gateway }).pipe(Effect.provide(services)),
          ),
  };
});
