// oxlint-disable effecttsgo/node-builtin-import -- Read by app.config.ts and the dev runner before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

/** Stacks under deploy/stages a local dev launch can connect to. */
const FWAI_DEV_STAGE_FILES = ["dev", "staging", "prod"] as const;
/** What a launch can pick by name; `none` leaves gateway and relay unset (no account gate). */
export const FWAI_DEV_STAGES = [...FWAI_DEV_STAGE_FILES, "none"] as const;
export type FwaiDevStage = (typeof FWAI_DEV_STAGES)[number];

/** Picks a stack by name in the shell or a root env file; `--stage` is the dev runner's spelling. */
const FWAI_DEV_STAGE_ENV = "T3CODE_FWAI_DEV_STAGE";
/**
 * Baked into dev web bundles: `default` (nobody chose; a desktop custom frontend drops it),
 * `chosen`, or `none`. Release builds never carry it (apps/web/src/cloud/fwaiDevDefaults.ts).
 */
export const FWAI_DEV_STACK_ENV = "T3CODE_FWAI_DEV_STACK";

const GATEWAY_KEYS = [
  "T3CODE_FWAI_GATEWAY_URL",
  "VITE_T3CODE_FWAI_GATEWAY_URL",
  "EXPO_PUBLIC_T3CODE_FWAI_GATEWAY_URL",
] as const;
const RELAY_KEYS = ["T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL"] as const;
const CLIENT_ID_KEYS = [
  "T3CODE_FWAI_CLIENT_ID",
  "VITE_T3CODE_FWAI_CLIENT_ID",
  "EXPO_PUBLIC_T3CODE_FWAI_CLIENT_ID",
] as const;
const CLOUD_KEYS = [
  "T3CODE_FWAI_CLOUD_URL",
  "VITE_T3CODE_FWAI_CLOUD_URL",
  "EXPO_PUBLIC_T3CODE_FWAI_CLOUD_URL",
] as const;
/** The local chat and Focus fixtures need no account, so they make `none` the default. */
const FIXTURE_KEYS = [
  "T3CODE_FWAI_CHAT_FIXTURE",
  "T3CODE_FWAI_FOCUS_FIXTURE",
  "EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE",
  "EXPO_PUBLIC_T3CODE_FWAI_FOCUS_FIXTURE",
] as const;

/**
 * For scripts that start dev servers or Metro for tests that pair without a fwai account.
 * Empty values also mask URLs a parent process left in the environment.
 */
export const FWAI_ACCOUNT_FREE_ENV: Readonly<Record<string, string>> = {
  [FWAI_DEV_STAGE_ENV]: "none",
  ...aliases(GATEWAY_KEYS, ""),
  ...aliases(RELAY_KEYS, ""),
  ...aliases(CLOUD_KEYS, ""),
};

type Environment = Readonly<Record<string, string | undefined>>;

export interface FwaiDevEndpoints {
  /** The stack these endpoints belong to; undefined for URLs that match none. */
  readonly stage: FwaiDevStage | undefined;
  /** What chose them: `default`, `fixture`, `--stage`, `environment`, `.env.local` or `.env`. */
  readonly source: string;
  /** Unset for `none`. */
  readonly gatewayUrl: string | undefined;
  readonly relayUrl: string | undefined;
  /** Every variable the dev servers, Vite configs and app.config.ts read. */
  readonly env: Readonly<Record<string, string>>;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- Thrown from app.config.ts with no Effect runtime; the dev runner wraps it in a tagged error.
export class FwaiDevEndpointsError extends Error {
  override readonly name = "FwaiDevEndpointsError";
}

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

/**
 * The gateway and relay a local dev launch uses: the shell, then `.env.local`, then `.env`, then
 * the dev stack (or `none` under a fixture). The first of those that names either URL must name
 * both, so one launch never pairs one stack's gateway with another's relay. Release builds never
 * call this.
 */
export function resolveFwaiDevEndpoints({
  shellEnv,
  stage,
  repoRoot = REPO_ROOT,
}: {
  readonly shellEnv: Environment;
  readonly stage?: FwaiDevStage | undefined;
  readonly repoRoot?: string;
}): FwaiDevEndpoints {
  const layers: ReadonlyArray<readonly [string, Environment]> = [
    ["environment", shellEnv],
    [".env.local", readEnvFile(NodePath.join(repoRoot, ".env.local"))],
    [".env", readEnvFile(NodePath.join(repoRoot, ".env"))],
  ];

  if (stage !== undefined) {
    const shellStage = shellEnv[FWAI_DEV_STAGE_ENV]?.trim();
    if (firstSet(shellEnv, GATEWAY_KEYS) || firstSet(shellEnv, RELAY_KEYS)) {
      throw new FwaiDevEndpointsError(
        `--stage ${stage} and a gateway or relay URL in the environment both pick a stack; use one.`,
      );
    }
    if (shellStage && shellStage !== stage) {
      throw new FwaiDevEndpointsError(
        `--stage ${stage} and ${FWAI_DEV_STAGE_ENV}=${shellStage} in the environment disagree; use one.`,
      );
    }
    refuseCloudUrl(layers, `--stage ${stage}`);
    const overridden = layers.slice(1).find(([, env]) => picksStack(env))?.[0];
    return fromStage(stage, overridden ? `--stage, over ${overridden}` : "--stage", repoRoot);
  }

  for (const [index, [source, env]] of layers.entries()) {
    const namedStage = env[FWAI_DEV_STAGE_ENV]?.trim();
    const gatewayUrl = firstSet(env, GATEWAY_KEYS);
    const relayUrl = firstSet(env, RELAY_KEYS);
    const cloudUrl = firstSet(env, CLOUD_KEYS);
    if (!picksStack(env)) {
      if (cloudUrl) {
        throw new FwaiDevEndpointsError(
          `${source} sets T3CODE_FWAI_CLOUD_URL without T3CODE_FWAI_GATEWAY_URL and T3CODE_RELAY_URL; it belongs to their stack. Set all three, or remove it.`,
        );
      }
      continue;
    }
    const lower = layers.slice(index + 1);
    if (namedStage) {
      if (gatewayUrl || relayUrl) {
        throw new FwaiDevEndpointsError(
          `${source} sets ${FWAI_DEV_STAGE_ENV} and a gateway or relay URL; keep one.`,
        );
      }
      refuseCloudUrl([[source, env], ...lower], `${FWAI_DEV_STAGE_ENV}=${namedStage}`);
      return fromStage(parseFwaiDevStage(namedStage, source), source, repoRoot);
    }
    if (!gatewayUrl || !relayUrl) {
      const [set, missing] = gatewayUrl
        ? ["T3CODE_FWAI_GATEWAY_URL", "T3CODE_RELAY_URL"]
        : ["T3CODE_RELAY_URL", "T3CODE_FWAI_GATEWAY_URL"];
      throw new FwaiDevEndpointsError(
        `${source} sets ${set} without ${missing}. Set both to use your own stack, or remove it to use the dev stack (deploy/stages/dev.env).`,
      );
    }
    // Vite and Metro re-read .env under this env, so a lower layer's cloud URL would come back.
    if (!cloudUrl) refuseCloudUrl(lower, `${source}'s gateway and relay`);
    return {
      stage: FWAI_DEV_STAGE_FILES.find((candidate) => {
        const file = readEnvFile(stageFilePath(candidate, repoRoot));
        return file.FWAI_GATEWAY_URL === gatewayUrl && file.FWAI_RELAY_URL === relayUrl;
      }),
      source,
      gatewayUrl,
      relayUrl,
      env: {
        ...aliases(GATEWAY_KEYS, gatewayUrl),
        ...aliases(RELAY_KEYS, relayUrl),
        ...(cloudUrl ? aliases(CLOUD_KEYS, cloudUrl) : {}),
        [FWAI_DEV_STACK_ENV]: "chosen",
      },
    };
  }
  const fixture = layers.some(([, env]) => FIXTURE_KEYS.some((key) => env[key]?.trim() === "1"));
  return fixture ? fromStage("none", "fixture", repoRoot) : fromStage("dev", "default", repoRoot);
}

function picksStack(env: Environment) {
  return Boolean(
    env[FWAI_DEV_STAGE_ENV]?.trim() || firstSet(env, GATEWAY_KEYS) || firstSet(env, RELAY_KEYS),
  );
}

function refuseCloudUrl(layers: ReadonlyArray<readonly [string, Environment]>, chosenBy: string) {
  const source = layers.find(([, env]) => firstSet(env, CLOUD_KEYS))?.[0];
  if (source === undefined) return;
  throw new FwaiDevEndpointsError(
    `${source} sets T3CODE_FWAI_CLOUD_URL, which would mix another stack's cloud with ${chosenBy}. A stage brings its own; remove it.`,
  );
}

function parseFwaiDevStage(value: string, source: string): FwaiDevStage {
  const stage = FWAI_DEV_STAGES.find((candidate) => candidate === value);
  if (stage === undefined) {
    throw new FwaiDevEndpointsError(
      `${source}: unknown stage "${value}"; use ${FWAI_DEV_STAGES.join(", ")}.`,
    );
  }
  return stage;
}

export function describeFwaiDevEndpoints(endpoints: FwaiDevEndpoints): string {
  const stack = endpoints.stage ?? "custom";
  const from =
    endpoints.source === "default" || endpoints.source === "fixture"
      ? endpoints.source
      : `from ${endpoints.source}`;
  if (endpoints.gatewayUrl === undefined || endpoints.relayUrl === undefined) {
    return `fwai stack=${stack} (${from}) no account: gateway and relay unset`;
  }
  return `fwai stack=${stack} (${from}) gateway=${endpoints.gatewayUrl} relay=${endpoints.relayUrl}`;
}

/**
 * The mobile dev client's endpoints, or nothing for preview and production builds, whose
 * environment comes from scripts/lib/fwai-stage.sh or EAS.
 */
export function fwaiMobileDevEndpointsEnv(
  shellEnv: Environment,
  appVariant: string | undefined,
  repoRoot = REPO_ROOT,
): Record<string, string> {
  if (appVariant !== "development") return {};
  const endpoints = resolveFwaiDevEndpoints({ shellEnv, repoRoot });
  // app.config.ts loads once per Metro start; tests load it many times.
  if (!reportedMobileEndpoints && !shellEnv.VITEST) {
    reportedMobileEndpoints = true;
    process.stderr.write(`[fwai] mobile dev ${describeFwaiDevEndpoints(endpoints)}\n`);
  }
  return { ...endpoints.env };
}

let reportedMobileEndpoints = false;

function fromStage(stage: FwaiDevStage, source: string, repoRoot: string): FwaiDevEndpoints {
  if (stage === "none") {
    // Empty, not absent: these override what app.config.ts and the dev runner read from .env.
    return {
      stage,
      source,
      gatewayUrl: undefined,
      relayUrl: undefined,
      env: { ...FWAI_ACCOUNT_FREE_ENV, [FWAI_DEV_STACK_ENV]: "none" },
    };
  }
  const path = stageFilePath(stage, repoRoot);
  if (!NodeFS.existsSync(path)) throw new FwaiDevEndpointsError(`${path} is missing.`);
  const file = readEnvFile(path);
  const gatewayUrl = file.FWAI_GATEWAY_URL?.trim();
  const relayUrl = file.FWAI_RELAY_URL?.trim();
  const clientId = file.FWAI_CLIENT_ID?.trim();
  const cloudUrl = file.FWAI_CLOUD_URL?.trim();
  if (!gatewayUrl || !relayUrl || !clientId) {
    throw new FwaiDevEndpointsError(
      `deploy/stages/${stage}.env must set FWAI_GATEWAY_URL, FWAI_RELAY_URL and FWAI_CLIENT_ID.`,
    );
  }
  return {
    stage,
    source,
    gatewayUrl,
    relayUrl,
    env: {
      ...aliases(GATEWAY_KEYS, gatewayUrl),
      ...aliases(RELAY_KEYS, relayUrl),
      ...aliases(CLIENT_ID_KEYS, clientId),
      ...(cloudUrl ? aliases(CLOUD_KEYS, cloudUrl) : {}),
      [FWAI_DEV_STACK_ENV]: source === "default" ? "default" : "chosen",
    },
  };
}

function stageFilePath(stage: FwaiDevStage, repoRoot: string) {
  return NodePath.join(repoRoot, "deploy", "stages", `${stage}.env`);
}

function aliases(keys: ReadonlyArray<string>, value: string) {
  return Object.fromEntries(keys.map((key) => [key, value]));
}

function firstSet(env: Environment, keys: ReadonlyArray<string>) {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function readEnvFile(path: string): Environment {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
