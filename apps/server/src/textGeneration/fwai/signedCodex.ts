// fwai: signs an ordinary `codex exec` text run (titles, commit messages…) whose provider is an
// fwai gateway. The token travels in the process env, named by `env_http_headers`, so it is not in
// the process list, and the user's config.toml is only read.
import { FWAI_ATTESTATION_HEADER, isFwaiGatewayOrigin } from "@t3tools/shared/fwaiGateway";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import { parse as parseToml } from "smol-toml";

import { fwaiGatewayConfig } from "../../fwai/fwaiPublicConfig.ts";
import type { CapturedGateway } from "./untrustedGateway.ts";

const ATTESTATION_ENV = "T3CODE_FWAI_ATTESTATION";

const tomlTable = (text: string): Record<string, unknown> => {
  try {
    return parseToml(text) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/** The values of `-c key=value` in the forms `codexExecLaunchArgs` leaves, in order. */
const configArgs = (args: ReadonlyArray<string>) =>
  args.flatMap((arg, index) =>
    arg === "-c" || arg === "--config"
      ? args.slice(index + 1, index + 2)
      : /^(?:-c|--config)=/u.test(arg)
        ? [arg.slice(arg.indexOf("=") + 1)]
        : [],
  );

/** One `-c` override. Codex takes a value that is not TOML as a plain string. */
const overrideTable = (override: string) => {
  const table = tomlTable(override);
  const equals = override.indexOf("=");
  return Object.keys(table).length > 0 || equals < 0
    ? table
    : tomlTable(
        `${override.slice(0, equals)}=${JSON.stringify(override.slice(equals + 1).trim())}`,
      );
};

/** Provider ids whose requests go to an fwai gateway, later configs overriding earlier ones. */
function gatewayProviderIds(
  configs: ReadonlyArray<Record<string, unknown>>,
  gatewayUrl: string | null,
): ReadonlyArray<string> {
  const baseUrls = new Map<string, unknown>();
  for (const config of configs) {
    if (!Predicate.isObject(config.model_providers)) continue;
    for (const [id, provider] of Object.entries(config.model_providers)) {
      if (Predicate.isObject(provider) && "base_url" in provider) {
        baseUrls.set(id, provider.base_url);
      }
    }
  }
  return [...baseUrls].flatMap(([id, url]) =>
    typeof url === "string" && isFwaiGatewayOrigin(url, gatewayUrl) ? [id] : [],
  );
}

const UNSIGNED = { args: [] as ReadonlyArray<string>, env: {} as NodeJS.ProcessEnv };

/** Arguments to add after the launch arguments, and the env they read; empty when unsigned. */
export const signCodexExec = Effect.fn("CodexText.sign")(function* (input: {
  readonly gateway: CapturedGateway;
  readonly codexHome: string;
  readonly launchArgs: ReadonlyArray<string>;
  readonly profiles: ReadonlyArray<string>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = ["config.toml", ...input.profiles.map((profile) => `${profile}.config.toml`)];
  const configs = yield* Effect.forEach(files, (file) =>
    fileSystem.readFileString(path.join(input.codexHome, file)).pipe(
      Effect.map(tomlTable),
      Effect.orElseSucceed(() => ({})),
    ),
  );
  const gatewayUrl = Option.match(yield* Effect.option(fwaiGatewayConfig), {
    onNone: () => null,
    onSome: (config) => config.gatewayUrl,
  });
  const ids = gatewayProviderIds(
    [...configs, ...configArgs(input.launchArgs).map(overrideTable)],
    gatewayUrl,
  ).filter((id) => /^[A-Za-z0-9_-]+$/u.test(id));
  if (ids.length === 0) return UNSIGNED;
  const token = yield* input.gateway.sign;
  if (Option.isNone(token)) return UNSIGNED;
  return {
    args: ids.flatMap((id) => [
      "--config",
      `model_providers.${id}.env_http_headers.${FWAI_ATTESTATION_HEADER}="${ATTESTATION_ENV}"`,
    ]),
    env: { [ATTESTATION_ENV]: token.value } as NodeJS.ProcessEnv,
  };
});
