import type { ProviderDriverKind } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "../collectStreamText.ts";
import type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceCommandAction,
} from "../maintenance.ts";

/**
 * A provider installed as a dependency of a project folder (`<project>/node_modules`). The update
 * runs that project's package manager in its folder and changes only this package.
 */
export type FwaiProjectPackageManager = "npm" | "pnpm" | "yarn" | "yarn-berry" | "bun";

type DependencySection = "dependencies" | "devDependencies" | "optionalDependencies";

export interface FwaiProjectLocalInstall {
  readonly packageName: string;
  readonly packageManager: FwaiProjectPackageManager;
  /** The folder holding the lockfile: the workspace root for a workspace. */
  readonly root: string;
  /** One lock per project folder, however the path to it was written. */
  readonly lockKey: string;
  /** Where the update command runs. */
  readonly cwd: string;
  /** `node_modules/<package>` of the copy T3 Code runs. */
  readonly packageDir: string;
  /** The command T3 Code launches. */
  readonly commandPath: string;
  /** Manifests, lockfiles and package manager config an update may write. */
  readonly files: ReadonlyArray<string>;
  /** Files that record download URLs. */
  readonly lockfiles: ReadonlyArray<string>;
  /** The registry the command downloads from; null is the project's own. */
  readonly registry: string | null;
  /** False for bun's binary lockfile, where a mirror's download URLs could not be taken out again. */
  readonly mirrorable: boolean;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly baseArgs: ReadonlyArray<string>;
  readonly restoreArgs: ReadonlyArray<string>;
  readonly rangePrefix: "^" | "~" | "";
  readonly installedVersion: Effect.Effect<string | null>;
  readonly latestVersion: (registry: string | null) => Effect.Effect<string | null>;
}

const FWAI_PROJECT_LOCK_KEY_PREFIX = "fwai-project:";

const SECTIONS: ReadonlyArray<DependencySection> = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
];
const SECTION_FLAGS: Record<
  FwaiProjectPackageManager,
  Record<DependencySection, string | null> & { readonly exact: string }
> = {
  npm: {
    dependencies: "--save-prod",
    devDependencies: "--save-dev",
    optionalDependencies: "--save-optional",
    exact: "--save-exact",
  },
  pnpm: {
    dependencies: "--save-prod",
    devDependencies: "--save-dev",
    optionalDependencies: "--save-optional",
    exact: "--save-exact",
  },
  yarn: {
    dependencies: null,
    devDependencies: "--dev",
    optionalDependencies: "--optional",
    exact: "--exact",
  },
  "yarn-berry": {
    dependencies: null,
    devDependencies: "--dev",
    optionalDependencies: "--optional",
    exact: "--exact",
  },
  bun: {
    dependencies: null,
    devDependencies: "--dev",
    optionalDependencies: "--optional",
    exact: "--exact",
  },
};
const LOCKFILES: Record<FwaiProjectPackageManager, ReadonlyArray<string>> = {
  npm: ["package-lock.json", "npm-shrinkwrap.json"],
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  "yarn-berry": ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
};
// `pnpm add --allow-build` records the approval in pnpm's workspace file.
const CONFIG_FILES: Partial<Record<FwaiProjectPackageManager, ReadonlyArray<string>>> = {
  pnpm: ["pnpm-workspace.yaml"],
};
const RESTORE_ARGS: Record<FwaiProjectPackageManager, ReadonlyArray<string>> = {
  npm: ["install", "--prefer-offline", "--no-audit", "--no-fund"],
  pnpm: ["install", "--prefer-offline"],
  yarn: ["install", "--prefer-offline"],
  "yarn-berry": ["install"],
  bun: ["install"],
};
/** Left in `node_modules` by the package manager that installed it. */
const NODE_MODULES_MARKERS: ReadonlyArray<readonly [string, "npm" | "pnpm" | "yarn"]> = [
  [".package-lock.json", "npm"],
  [".modules.yaml", "pnpm"],
  [".yarn-integrity", "yarn"],
  [".yarn-state.yml", "yarn"],
];
// A path into pnpm's or bun's store names one version; an update installs the next one elsewhere.
const STORE_PATH = /\/\.(?:pnpm|bun)\/[^/]+\/node_modules\//i;
// npx, `pnpm dlx`, `yarn dlx` and bunx run packages from throwaway folders.
const EPHEMERAL_PATH = /\/(?:_npx|dlx)\/|\/(?:dlx|bunx)-[^/]*\//;
// Apps and editor extensions ship their own dependencies.
const BUNDLED_PATH =
  /\.app\/contents\/|\/resources\/app(?:\.asar\.unpacked)?\/|\/\.[^/]+\/extensions\//;
// The server's production settings would make the package manager prune the project's dev dependencies.
const PRODUCTION_ENV =
  /^(?:NODE_ENV|YARN_PRODUCTION|npm_config_(?:omit|production|only|include|dev|global|location|prefix))$/i;
const RANGE = /^([\^~]?)(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const PROBE_TIMEOUT = Duration.seconds(60);
const PROBE_MAX_BYTES = 256 * 1_024;

const Manifest = Schema.Struct({
  name: Schema.optional(Schema.Unknown),
  version: Schema.optional(Schema.Unknown),
  bin: Schema.optional(Schema.Unknown),
  packageManager: Schema.optional(Schema.Unknown),
  workspaces: Schema.optional(Schema.Unknown),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
type Manifest = typeof Manifest.Type;
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest));
const OutdatedEntry = Schema.Struct({ latest: Schema.optional(Schema.String) });
const decodeOutdated = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.Array(OutdatedEntry), OutdatedEntry])),
  ),
);
const decodeYarnInfoLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ type: Schema.String, data: Schema.optional(Schema.Unknown) }),
  ),
);
const decodeYarnBerryInfo = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: Schema.optional(Schema.String) })),
);

const slash = (path: string) => path.replaceAll("\\", "/");
const lower = (path: string) => slash(path).toLowerCase();
const nativePath = (path: string, platform: NodeJS.Platform) =>
  platform === "win32" ? path.replaceAll("/", "\\") : path;
const join = (dir: string, ...names: ReadonlyArray<string>) =>
  [dir.replace(/\/+$/, ""), ...names].join("/");
function parent(path: string): string {
  const index = path.lastIndexOf("/");
  if (index <= 0) return "/";
  const head = path.slice(0, index);
  return /^[A-Za-z]:$/.test(head) ? `${head}/` : head;
}
const relative = (root: string, dir: string) =>
  lower(dir) === lower(root) ? "" : dir.slice(root.replace(/\/+$/, "").length + 1);
const isUnder = (path: string, dir: string) =>
  lower(path).startsWith(`${lower(dir).replace(/\/+$/, "")}/`);

function quoteWord(word: string, platform: NodeJS.Platform): string {
  const safeWord = platform === "win32" ? /^[\w./:\\@=-]+$/ : /^[\w./:@=-]+$/;
  if (safeWord.test(word)) return word;
  return platform === "win32"
    ? `'${word.replace(/['\u2018\u2019]/g, "$&$&")}'`
    : `'${word.replaceAll("'", "'\\''")}'`;
}

function binNames(manifest: Manifest, packageName: string): ReadonlyArray<string> {
  if (typeof manifest.bin === "string") return [packageName.replace(/^@[^/]+\//, "")];
  return manifest.bin !== null && typeof manifest.bin === "object" ? Object.keys(manifest.bin) : [];
}

function declaredSpec(
  manifest: Manifest,
  packageName: string,
): { readonly section: DependencySection; readonly spec: string } | "conflict" | null {
  const found = SECTIONS.flatMap((section) => {
    const spec = manifest[section]?.[packageName];
    return typeof spec === "string" ? [{ section, spec }] : [];
  });
  if (found.length === 0) return null;
  // npm 6 wrote optional dependencies into `dependencies` too.
  const optional = found.find((entry) => entry.section === "optionalDependencies");
  if (optional && found.every((entry) => entry.spec === optional.spec)) return optional;
  return found.length === 1 ? found[0]! : "conflict";
}

function workspacePatterns(manifest: Manifest | null): ReadonlyArray<string> | null {
  const workspaces = manifest?.workspaces;
  const list = Array.isArray(workspaces)
    ? workspaces
    : workspaces !== null && typeof workspaces === "object" && "packages" in workspaces
      ? (workspaces as { readonly packages?: unknown }).packages
      : undefined;
  return Array.isArray(list) ? list.filter((entry) => typeof entry === "string") : null;
}

function pnpmWorkspacePatterns(yaml: string): ReadonlyArray<string> | null {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start < 0) return null;
  const patterns: Array<string> = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const item = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(line)?.[1];
    if (item) patterns.push(item);
  }
  return patterns;
}

const globSegment = (segment: string) =>
  new RegExp(`^${segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`, "i");

function matchesWorkspace(patterns: ReadonlyArray<string>, rel: string): boolean {
  const matches = (pattern: string) =>
    new RegExp(
      `^${pattern
        .replace(/^\.\//, "")
        .replace(/\/+$/, "")
        .split("/")
        .map((segment) =>
          segment === "**"
            ? ".*"
            : segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*"),
        )
        .join("/")}$`,
      "i",
    ).test(rel);
  return (
    patterns.some((pattern) => !pattern.startsWith("!") && matches(pattern)) &&
    !patterns.some((pattern) => pattern.startsWith("!") && matches(pattern.slice(1)))
  );
}

function parseBunOutdated(output: string, packageName: string): string | null {
  let latestColumn = -1;
  for (const line of output.split(/\r?\n/)) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells[1] === "Package") latestColumn = cells.indexOf("Latest");
    else if (latestColumn > 0 && cells[1]?.replace(/\s*\(.*\)$/, "") === packageName) {
      return cells[latestColumn]?.replace(/\s*\*$/, "") || null;
    }
  }
  return null;
}

/** A package manager command run in the project, with its exit code and output. */
export const runProjectCommand = Effect.fn("FwaiProjectLocal.runProjectCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeout?: Duration.Duration | null;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = { ...stripAppImageRuntimeEnv(yield* HostProcess.Environment), ...options.env };
  const run = Effect.gen(function* () {
    // Windows package managers are `.cmd` shims that need the shell.
    const resolved = yield* resolveSpawnCommand(command, args, { env, extendEnv: true });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: options.cwd,
        env,
        extendEnv: true,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: PROBE_MAX_BYTES }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: PROBE_MAX_BYTES }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return { exitCode: Number(exitCode), stdout: stdout.text, stderr: stderr.text };
  }).pipe(Effect.scoped);
  const timeout = options.timeout === undefined ? PROBE_TIMEOUT : options.timeout;
  return yield* (
    timeout === null ? run : run.pipe(Effect.timeoutOption(timeout), Effect.map(Option.getOrNull))
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Project package manager command failed to run", {
        command,
        subcommand: args[0],
        cause,
      }).pipe(Effect.as(null)),
    ),
  );
});

function buildAction(
  install: FwaiProjectLocalInstall,
  tail: ReadonlyArray<string>,
  registry: string | null,
): ProviderMaintenanceCommandAction {
  const { packageManager, platform } = install;
  const executable = packageManager === "yarn-berry" ? "yarn" : packageManager;
  const berryRegistry = packageManager === "yarn-berry" ? registry : null;
  const args = [
    ...install.baseArgs,
    ...(registry && !berryRegistry ? [`--registry=${registry}`] : []),
    ...tail,
  ];
  const env = berryRegistry
    ? { ...install.env, YARN_NPM_REGISTRY_SERVER: berryRegistry }
    : install.env;
  const quote = (word: string) => quoteWord(word, platform);
  const envPrefix = berryRegistry
    ? platform === "win32"
      ? `$env:YARN_NPM_REGISTRY_SERVER='${berryRegistry}'; `
      : `YARN_NPM_REGISTRY_SERVER=${quote(berryRegistry)} `
    : "";
  // Shown for copying: it must update this project from any folder.
  const command = `cd ${quote(install.cwd)}${platform === "win32" ? ";" : " &&"} ${envPrefix}${[
    executable,
    ...args,
  ]
    .map(quote)
    .join(" ")}`;
  return {
    command,
    executable,
    args,
    lockKey: install.lockKey,
    env,
    cwd: install.cwd,
    fwaiProject: { ...install, registry },
  };
}

/** The same update downloading from `registry`, or from the project's own registry when null. */
export function withRegistry(
  update: ProviderMaintenanceCommandAction,
  registry: string | null,
): ProviderMaintenanceCommandAction {
  const install = update.fwaiProject;
  const spec = update.args.at(-1);
  return install && spec && (registry === null || install.mirrorable)
    ? buildAction(install, [spec], registry)
    : update;
}

/**
 * Pins a project update to `version`. The latest release keeps the project's range style
 * (`^`, `~` or exact), so the package manager installs what the version check found.
 */
export function pinUpdate(
  update: ProviderMaintenanceCommandAction,
  version: string | null,
  purpose: "latest" | "target",
): ProviderMaintenanceCommandAction | null {
  const install = update.fwaiProject;
  if (!install || !version || !VERSION.test(version)) return purpose === "latest" ? update : null;
  const prefix = purpose === "latest" ? install.rangePrefix : "";
  return buildAction(install, [`${install.packageName}@${prefix}${version}`], install.registry);
}

/** Reinstalls what the project's restored manifests and lockfile name, from the same registry. */
export function restoreAction(install: FwaiProjectLocalInstall): ProviderMaintenanceCommandAction {
  return buildAction(
    { ...install, cwd: install.root, baseArgs: install.restoreArgs },
    [],
    install.registry,
  );
}

interface ProjectLocation {
  readonly nodeModules: string;
  readonly command: string | null;
}

function locate(
  resolvedCommandPath: string,
  realCommandPath: string,
  packageName: string,
): ProjectLocation | null {
  // A link to a pnpm `.bin` shell shim resolves to the shim, which is a file of its own.
  for (const path of [resolvedCommandPath, realCommandPath]) {
    const bin = /^(.*\/node_modules)\/\.bin\/([^/]+)$/i.exec(slash(path));
    if (bin) {
      return { nodeModules: bin[1]!, command: bin[2]!.replace(/\.(?:cmd|ps1|exe|bunx)$/i, "") };
    }
  }
  const real = slash(realCommandPath);
  const index = real.toLowerCase().lastIndexOf(`/node_modules/${packageName.toLowerCase()}/`);
  if (index < 0) return null;
  // pnpm and bun's isolated layout keep packages in a store below the project's node_modules.
  const nodeModules = real
    .slice(0, index + "/node_modules".length)
    .replace(/\/node_modules\/\.(?:pnpm|bun)\/[^/]+\/node_modules$/i, "/node_modules");
  return { nodeModules, command: null };
}

/**
 * Update capabilities for a provider installed in a project's `node_modules`, or null when no
 * project manifest names it or no package manager can be told apart.
 */
export const resolveMaintenance = Effect.fn("FwaiProjectLocal.resolveMaintenance")(function* (
  owner: { readonly provider: ProviderDriverKind; readonly npmPackageName: string },
  context: {
    readonly resolvedCommandPath: string;
    readonly realCommandPath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
  },
) {
  const packageName = owner.npmPackageName;
  const { platform } = context;
  const located = locate(context.resolvedCommandPath, context.realCommandPath, packageName);
  if (!located) return null;
  const fileSystem = yield* FileSystem.FileSystem;
  // The path T3 Code runs, or a link to it from outside node_modules, must not name one store
  // version. The package manager rewrites its own `.bin` links when it updates.
  const runPath = slash(context.resolvedCommandPath);
  const linkTarget = runPath.toLowerCase().includes("/node_modules/")
    ? ""
    : yield* fileSystem.readLink(context.resolvedCommandPath).pipe(Effect.orElseSucceed(() => ""));
  if (STORE_PATH.test(runPath) || STORE_PATH.test(`/${slash(linkTarget)}`)) return null;
  const project = parent(located.nodeModules);
  const checked = [`${lower(project)}/`, lower(context.realCommandPath)];
  if (
    checked[0]!.includes("/node_modules/") ||
    checked.some((path) => EPHEMERAL_PATH.test(path) || BUNDLED_PATH.test(path))
  ) {
    return null;
  }

  const exists = (path: string) => fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
  const readText = (path: string) =>
    fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => null));
  const readManifest = (dir: string) =>
    readText(join(dir, "package.json")).pipe(
      Effect.map((text) => (text === null ? null : Option.getOrNull(decodeManifest(text)))),
    );
  const realPath = (path: string) =>
    fileSystem.realPath(path).pipe(
      Effect.map(slash),
      Effect.orElseSucceed(() => path),
    );

  const packageDir = join(located.nodeModules, packageName);
  const packageManifest = yield* readManifest(packageDir);
  if (!packageManifest || packageManifest.name !== packageName) return null;
  // The command must run this package, not another one's command of the same name.
  const realCommand = slash(context.realCommandPath);
  // Windows and pnpm write `.bin` shims as files; npm, Yarn and bun link them into the package.
  // The folder is compared by its real path, since the project can sit behind a link (macOS /tmp).
  const shim =
    located.command !== null &&
    lower(parent(realCommand)) === lower(yield* realPath(join(located.nodeModules, ".bin")));
  const runsPackage = shim
    ? binNames(packageManifest, packageName).some(
        (name) => name.toLowerCase() === located.command!.toLowerCase(),
      )
    : isUnder(realCommand, yield* realPath(packageDir));
  if (!runsPackage) return null;

  // The workspace whose lockfile records this project, if any.
  let root = project;
  let patterns: ReadonlyArray<string> | null = null;
  for (let dir = project; ; dir = parent(dir)) {
    const manifest = yield* readManifest(dir);
    const pnpmWorkspace = yield* readText(join(dir, "pnpm-workspace.yaml"));
    const found =
      workspacePatterns(manifest) ??
      (pnpmWorkspace === null ? null : pnpmWorkspacePatterns(pnpmWorkspace));
    if (found && (dir === project || matchesWorkspace(found, relative(dir, project)))) {
      root = dir;
      patterns = found;
      break;
    }
    if (parent(dir) === dir) break;
  }

  const rootManifest = yield* readManifest(root);
  // Lockfiles and the `packageManager` field, settled by node_modules markers when they disagree.
  const lockfileManagers = new Set<"npm" | "pnpm" | "yarn" | "bun">();
  for (const [manager, names] of [
    ["npm", LOCKFILES.npm],
    ["pnpm", LOCKFILES.pnpm],
    ["yarn", LOCKFILES.yarn],
    ["bun", LOCKFILES.bun],
  ] as const) {
    for (const name of names) {
      if (yield* exists(join(root, name))) lockfileManagers.add(manager);
    }
  }
  const declaredManager =
    typeof rootManifest?.packageManager === "string"
      ? /^(npm|pnpm|yarn|bun)@/.exec(rootManifest.packageManager)?.[1]
      : undefined;
  const clues = new Set<string>(lockfileManagers);
  if (declaredManager) clues.add(declaredManager);
  const markers = new Set<string>();
  for (const dir of new Set([join(root, "node_modules"), located.nodeModules])) {
    for (const [name, manager] of NODE_MODULES_MARKERS) {
      if (yield* exists(join(dir, name))) markers.add(manager);
    }
  }
  const [clue] = clues;
  const [marker] = markers;
  const family =
    clues.size === 1 && (markers.size === 0 || markers.has(clue!))
      ? clue
      : markers.size === 1
        ? marker
        : undefined;
  if (!family) return null;
  let packageManager: FwaiProjectPackageManager = family as FwaiProjectPackageManager;
  if (family === "yarn") {
    const lockfile = (yield* readText(join(root, "yarn.lock"))) ?? "";
    const declaredYarn =
      declaredManager === "yarn" ? /^yarn@(\d+)/.exec(String(rootManifest?.packageManager)) : null;
    const berry =
      (declaredYarn !== null && Number(declaredYarn[1]) >= 2) ||
      lockfile.includes("__metadata:") ||
      (yield* exists(join(root, ".yarnrc.yml"))) ||
      (yield* exists(join(located.nodeModules, ".yarn-state.yml")));
    packageManager = berry ? "yarn-berry" : "yarn";
  }

  // The manifests that name the package. A hoisted copy at a workspace root serves them all,
  // except that pnpm links a root's own dependency there whichever linker it uses.
  const rootDeclares = rootManifest !== null && declaredSpec(rootManifest, packageName) !== null;
  const manifestDirs =
    project === root && patterns && !(packageManager === "pnpm" && rootDeclares)
      ? [root, ...(yield* workspaceMembers(fileSystem, root, patterns))]
      : [project];
  const declaring: Array<{
    readonly dir: string;
    readonly section: DependencySection;
    readonly prefix: string;
    readonly exact: boolean;
  }> = [];
  for (const dir of manifestDirs) {
    const manifest = dir === root ? rootManifest : yield* readManifest(dir);
    const declared = manifest ? declaredSpec(manifest, packageName) : null;
    if (declared === "conflict") return null;
    if (declared === null) continue;
    // Git, file, alias and tag specs are not updated from the registry.
    const range = RANGE.exec(declared.spec);
    if (!range) return null;
    declaring.push({
      dir,
      section: declared.section,
      prefix: range[1]!,
      exact: range[1] === "" && VERSION.test(range[2]!),
    });
  }
  const [first] = declaring;
  if (!first) return null;
  if (declaring.some((entry) => entry.prefix !== first.prefix || entry.exact !== first.exact)) {
    return null;
  }
  const sameSection = declaring.every((entry) => entry.section === first.section);
  const several = declaring.length > 1;
  if (several && packageManager !== "npm" && packageManager !== "yarn-berry") return null;

  const flags = SECTION_FLAGS[packageManager];
  const sectionFlag = sameSection ? flags[first.section] : null;
  const exactFlag = first.exact ? [flags.exact] : [];
  const env = sanitizedEnv(
    { ...(yield* HostProcess.Environment), ...context.env },
    context.env,
    packageManager,
  );
  let cwd: string;
  let baseArgs: Array<string>;
  switch (packageManager) {
    case "npm": {
      cwd = root;
      const members = declaring.filter((entry) => entry.dir !== root);
      baseArgs = [
        "install",
        ...members.map((entry) => `--workspace=${relative(root, entry.dir)}`),
        ...(members.length > 0 && members.length < declaring.length
          ? ["--include-workspace-root"]
          : []),
        ...(sectionFlag ? [sectionFlag] : []),
        // npm refuses `--allow-scripts` in a project: its own `allowScripts` settings decide.
        ...exactFlag,
      ];
      break;
    }
    case "pnpm": {
      cwd = first.dir;
      const pnpmVersion = yield* runProjectCommand("pnpm", ["--version"], { cwd, env });
      const version = pnpmVersion?.exitCode === 0 ? pnpmVersion.stdout.trim() : "";
      baseArgs = [
        "add",
        ...(cwd === root && patterns ? ["--workspace-root"] : []),
        ...(sectionFlag ? [sectionFlag] : []),
        ...exactFlag,
        // pnpm 10 skips unapproved scripts; the approval flag requires 10.4+.
        ...(version && satisfiesSemverRange(version, ">=10.4.0")
          ? [`--allow-build=${packageName}`]
          : []),
      ];
      break;
    }
    case "yarn":
    case "bun": {
      cwd = first.dir;
      baseArgs = [
        "add",
        ...(packageManager === "yarn" && cwd === root && patterns ? ["-W"] : []),
        ...(sectionFlag ? [sectionFlag] : []),
        ...exactFlag,
      ];
      break;
    }
    case "yarn-berry": {
      // `yarn up` updates every workspace that names the package, each in its own section.
      cwd = several ? root : first.dir;
      baseArgs = several
        ? ["up", ...exactFlag]
        : ["add", ...(sectionFlag ? [sectionFlag] : []), ...exactFlag];
      break;
    }
  }

  const services = yield* Effect.context<
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  >();
  const native = (path: string) => nativePath(path, platform);
  const installedVersion = readManifest(packageDir).pipe(
    Effect.map((manifest) =>
      typeof manifest?.version === "string" && VERSION.test(manifest.version)
        ? manifest.version
        : null,
    ),
    Effect.provideContext(services),
  );
  const lookupWorkspace =
    packageManager === "npm" && first.dir !== root
      ? [`--workspace=${relative(root, first.dir)}`]
      : [];
  const latestVersion = (registry: string | null) =>
    lookupLatestVersion({
      packageManager,
      packageName,
      cwd: native(cwd),
      env:
        registry && packageManager === "yarn-berry"
          ? { ...env, YARN_NPM_REGISTRY_SERVER: registry }
          : registry && packageManager === "bun"
            ? { ...env, BUN_CONFIG_REGISTRY: registry }
            : env,
      registryArgs:
        registry && packageManager !== "yarn-berry" && packageManager !== "bun"
          ? [`--registry=${registry}`]
          : [],
      workspaceArgs: lookupWorkspace,
      installedVersion,
    }).pipe(Effect.provideContext(services));

  const realRoot = lower(yield* realPath(root));
  const lockfileNames = [...LOCKFILES[packageManager], ...(CONFIG_FILES[packageManager] ?? [])];
  const install: FwaiProjectLocalInstall = {
    packageName,
    packageManager,
    root: native(root),
    lockKey: `${FWAI_PROJECT_LOCK_KEY_PREFIX}${realRoot}`,
    cwd: native(cwd),
    packageDir: native(packageDir),
    commandPath: context.resolvedCommandPath,
    files: [
      ...new Set([
        ...[root, ...declaring.map((entry) => entry.dir)].map((dir) => join(dir, "package.json")),
        ...lockfileNames.map((name) => join(root, name)),
      ]),
    ].map(native),
    lockfiles: [
      ...LOCKFILES[packageManager].map((name) => join(root, name)),
      // npm's hidden lockfile also records download URLs.
      ...(packageManager === "npm" ? [join(root, "node_modules", ".package-lock.json")] : []),
    ].map(native),
    registry: null,
    mirrorable:
      packageManager !== "bun" ||
      (yield* exists(join(root, "bun.lock"))) ||
      !(yield* exists(join(root, "bun.lockb"))),
    platform,
    env,
    baseArgs,
    restoreArgs: RESTORE_ARGS[packageManager],
    rangePrefix: first.exact ? "" : (first.prefix as "^" | "~" | ""),
    installedVersion,
    latestVersion,
  };
  const update = buildAction(install, [`${packageName}@latest`], null);
  const capabilities: ProviderMaintenanceCapabilities = {
    provider: owner.provider,
    packageName,
    update,
    // Only the project's package manager knows what it would install.
    latestVersion: null,
    latestVersionCacheKey: ["fwai-project", realRoot, packageName, "official"].join("\0"),
    lookupLatestVersion: latestVersion(null),
  };
  return capabilities;
});

function sanitizedEnv(
  effective: NodeJS.ProcessEnv,
  providerEnv: NodeJS.ProcessEnv,
  packageManager: FwaiProjectPackageManager,
): NodeJS.ProcessEnv {
  return {
    ...providerEnv,
    ...Object.fromEntries(
      Object.keys(effective)
        .filter((name) => PRODUCTION_ENV.test(name))
        .map((name) => [name, undefined]),
    ),
    // Nothing answers corepack's download prompt.
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    // Yarn turns on immutable installs under CI, which refuses any lockfile change.
    ...(packageManager === "yarn-berry" ? { YARN_ENABLE_IMMUTABLE_INSTALLS: "false" } : {}),
  };
}

const workspaceMembers = Effect.fn("fwaiProjectLocal.workspaceMembers")(function* (
  fileSystem: FileSystem.FileSystem,
  root: string,
  patterns: ReadonlyArray<string>,
) {
  const listDirs = (dir: string) =>
    fileSystem.readDirectory(dir).pipe(
      Effect.map((names) =>
        names
          .filter((name) => name !== "node_modules" && !name.startsWith("."))
          .map((name) => join(dir, name)),
      ),
      Effect.orElseSucceed(() => []),
    );
  const members = new Set<string>();
  for (const pattern of patterns.filter((entry) => !entry.startsWith("!"))) {
    const segments = pattern.replace(/^\.\//, "").replace(/\/+$/, "").split("/");
    // Members live inside the workspace.
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      continue;
    }
    let dirs = [root];
    for (const segment of segments) {
      if (segment === "**") {
        // Workspace globs rarely nest deeper than a few folders.
        const found = [...dirs];
        let level = dirs;
        for (let depth = 0; depth < 4 && level.length > 0; depth++) {
          level = (yield* Effect.forEach(level, listDirs)).flat();
          found.push(...level);
        }
        dirs = found;
      } else if (segment.includes("*")) {
        const matcher = globSegment(segment);
        dirs = (yield* Effect.forEach(dirs, listDirs))
          .flat()
          .filter((dir) => matcher.test(dir.slice(dir.lastIndexOf("/") + 1)));
      } else {
        dirs = dirs.map((dir) => join(dir, segment));
      }
    }
    for (const dir of dirs) {
      if (dir !== root && matchesWorkspace(patterns, relative(root, dir))) members.add(dir);
    }
  }
  return [...members];
});

const lookupLatestVersion = Effect.fn("fwaiProjectLocal.lookupLatestVersion")(function* (input: {
  readonly packageManager: FwaiProjectPackageManager;
  readonly packageName: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly registryArgs: ReadonlyArray<string>;
  readonly workspaceArgs: ReadonlyArray<string>;
  readonly installedVersion: Effect.Effect<string | null>;
}) {
  const { packageName, cwd, env, registryArgs } = input;
  const valid = (version: string | null | undefined) =>
    version && VERSION.test(version.trim()) ? version.trim() : null;
  switch (input.packageManager) {
    case "npm":
    case "pnpm": {
      // `outdated` applies minimum release age settings, which `view` ignores.
      const result = yield* runProjectCommand(
        input.packageManager,
        input.packageManager === "npm"
          ? ["outdated", "--json", ...input.workspaceArgs, ...registryArgs, packageName]
          : ["outdated", "--reporter=silent", "--format", "json", ...registryArgs, packageName],
        // npm leaves a killed packument download in its cache, so npm is not timed out.
        { cwd, env, timeout: input.packageManager === "npm" ? null : PROBE_TIMEOUT },
      );
      // `outdated` exits 1 when updates are available.
      if (!result || (result.exitCode !== 0 && result.exitCode !== 1)) return null;
      const entries = Option.getOrUndefined(decodeOutdated(result.stdout.trim() || "{}"));
      if (!entries || "error" in entries) return null;
      const entry = entries[packageName];
      const latest = valid((Array.isArray(entry) ? entry[0] : entry)?.latest);
      // Nothing listed means the installed release is still the newest it would install.
      return latest ?? (entry === undefined ? yield* input.installedVersion : null);
    }
    case "yarn": {
      const result = yield* runProjectCommand(
        "yarn",
        ["info", packageName, "version", "--json", ...registryArgs],
        { cwd, env },
      );
      if (result?.exitCode !== 0) return null;
      for (const line of result.stdout.split(/\r?\n/)) {
        const parsed = Option.getOrUndefined(decodeYarnInfoLine(line));
        if (parsed?.type === "inspect" && typeof parsed.data === "string")
          return valid(parsed.data);
      }
      return null;
    }
    case "yarn-berry": {
      const result = yield* runProjectCommand(
        "yarn",
        ["npm", "info", packageName, "--fields", "version", "--json"],
        { cwd, env },
      );
      if (result?.exitCode !== 0) return null;
      return valid(Option.getOrUndefined(decodeYarnBerryInfo(result.stdout.trim()))?.version);
    }
    case "bun": {
      // FORCE_COLOR=1 draws the table with box characters and splits versions with ANSI codes.
      const result = yield* runProjectCommand("bun", ["outdated", packageName], {
        cwd,
        env: { ...env, FORCE_COLOR: "0" },
      });
      if (result?.exitCode !== 0) return null;
      return valid(parseBunOutdated(result.stdout, packageName)) ?? (yield* input.installedVersion);
    }
  }
});
