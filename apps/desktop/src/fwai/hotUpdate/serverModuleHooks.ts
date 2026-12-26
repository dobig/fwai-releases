/* oxlint-disable t3code/no-global-process-runtime -- Runs as a --require preload in the local server, before any Effect runtime exists. */
// oxlint-disable effecttsgo/node-builtin-import -- installs Node module and child_process hooks from a preload, before any Effect runtime exists
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

/** Set on the local server only while it runs from a runtime bundle. */
export const RUNTIME_BUNDLE_ROOT_ENV = "T3CODE_FWAI_RUNTIME_BUNDLE_ROOT";
/** The package's server root (`app.asar`, or `server.asar` on Windows) holding `node_modules`. */
export const RUNTIME_BUILTIN_ROOT_ENV = "T3CODE_FWAI_RUNTIME_BUILTIN_ROOT";

export interface ServerModuleRoots {
  readonly bundleUrls: ReadonlyArray<string>;
  readonly bundlePaths: ReadonlyArray<string>;
  readonly builtinUrl: string;
  readonly caseInsensitive: boolean;
}

const withSlash = (value: string, separator: string) =>
  value.endsWith(separator) ? value : value + separator;

export function makeServerModuleRoots(input: {
  readonly bundleRoot: string;
  readonly builtinRoot: string;
  readonly platform: NodeJS.Platform;
  readonly realpath: (path: string) => string;
}): ServerModuleRoots {
  const pathModule = input.platform === "win32" ? NodePath.win32 : NodePath.posix;
  let realBundleRoot = input.bundleRoot;
  try {
    realBundleRoot = input.realpath(input.bundleRoot);
  } catch {}
  // Node keys modules by real path, so match both spellings (macOS /var is /private/var).
  const roots = [...new Set([input.bundleRoot, realBundleRoot])];
  const toUrl = (path: string) =>
    withSlash(NodeURL.pathToFileURL(path, { windows: input.platform === "win32" }).href, "/");
  return {
    bundleUrls: roots.map(toUrl),
    bundlePaths: roots.map((root) => withSlash(root, pathModule.sep)),
    builtinUrl: toUrl(input.builtinRoot),
    caseInsensitive: input.platform === "win32",
  };
}

export function isBareSpecifier(specifier: string): boolean {
  if (/^[./\\#]/.test(specifier)) return false;
  // URLs and Windows drive paths.
  return !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier);
}

function stripPrefix(
  value: string,
  prefixes: ReadonlyArray<string>,
  caseInsensitive: boolean,
): string | undefined {
  const comparable = caseInsensitive ? value.toLowerCase() : value;
  for (const prefix of prefixes) {
    if (comparable.startsWith(caseInsensitive ? prefix.toLowerCase() : prefix)) {
      return value.slice(prefix.length);
    }
  }
  return undefined;
}

/** The same module's URL inside the package, so its packages resolve as they would there. */
export function toBuiltinParentUrl(
  roots: ServerModuleRoots,
  parentUrl: string,
): string | undefined {
  const rest = stripPrefix(parentUrl, roots.bundleUrls, roots.caseInsensitive);
  return rest === undefined ? undefined : roots.builtinUrl + rest;
}

function referencesBundle(roots: ServerModuleRoots, arg: string): boolean {
  if (stripPrefix(arg, roots.bundlePaths, roots.caseInsensitive) !== undefined) return true;
  // `node -e` workers embed their module URL in the evaluated source.
  const comparable = roots.caseInsensitive ? arg.toLowerCase() : arg;
  return roots.bundleUrls.some((url) =>
    comparable.includes(roots.caseInsensitive ? url.toLowerCase() : url),
  );
}

/**
 * The server re-runs its own entry (and `-e` workers) with `process.execPath`. Those children get
 * this preload too; anything else it spawns, such as provider CLIs, is left untouched.
 */
export function withHooksPreload(
  roots: ServerModuleRoots,
  input: {
    readonly hooksPath: string;
    readonly execPath: string;
    readonly file: unknown;
    readonly args: unknown;
  },
): unknown {
  const { args } = input;
  if (input.file !== input.execPath || !Array.isArray(args)) return args;
  if (args.includes(input.hooksPath)) return args;
  if (!args.some((arg) => typeof arg === "string" && referencesBundle(roots, arg))) return args;
  return ["--require", input.hooksPath, ...args];
}

type SpawnLike = (this: unknown, file: unknown, args?: unknown, ...rest: unknown[]) => unknown;

function wrapSpawnLike(
  original: SpawnLike,
  patchArgs: (file: unknown, args: unknown) => unknown,
): SpawnLike {
  const wrapped: SpawnLike = function (this: unknown, file, args, ...rest) {
    return Reflect.apply(original, this, [file, patchArgs(file, args), ...rest]);
  };
  Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
  const custom = (original as unknown as Record<symbol, unknown>)[NodeUtil.promisify.custom];
  if (typeof custom === "function") {
    Object.defineProperty(wrapped, NodeUtil.promisify.custom, {
      value: wrapSpawnLike(custom as SpawnLike, patchArgs),
      configurable: true,
    });
  }
  return wrapped;
}

/** Installs the hooks when the server runs from a runtime bundle; a no-op otherwise. */
export function installServerModuleHooks(
  env: NodeJS.ProcessEnv,
  hooksPath: string,
): ServerModuleRoots | undefined {
  const bundleRoot = env[RUNTIME_BUNDLE_ROOT_ENV];
  const builtinRoot = env[RUNTIME_BUILTIN_ROOT_ENV];
  if (env.ELECTRON_RUN_AS_NODE !== "1" || !bundleRoot || !builtinRoot) return undefined;
  const roots = makeServerModuleRoots({
    bundleRoot,
    builtinRoot,
    platform: process.platform,
    realpath: NodeFS.realpathSync,
  });

  const requireByParent = new Map<string, NodeJS.Require>();
  NodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (!isBareSpecifier(specifier) || NodeModule.isBuiltin(specifier) || !context.parentURL) {
        return next(specifier, context);
      }
      const parentURL = toBuiltinParentUrl(roots, context.parentURL);
      if (parentURL === undefined) return next(specifier, context);
      if (context.conditions?.includes("require")) {
        // require() resolves from the parent module's lookup paths, not from parentURL.
        let require = requireByParent.get(parentURL);
        if (require === undefined) {
          require = NodeModule.createRequire(parentURL);
          requireByParent.set(parentURL, require);
        }
        return { url: NodeURL.pathToFileURL(require.resolve(specifier)).href, shortCircuit: true };
      }
      return next(specifier, { ...context, parentURL });
    },
  });

  // Patch the real exports objects; a bundler's namespace import may be a copy.
  const moduleExports = process.getBuiltinModule("node:module");
  const findPackageJSON = moduleExports.findPackageJSON;
  moduleExports.findPackageJSON = (specifier, base) => {
    if (typeof specifier !== "string" || !isBareSpecifier(specifier) || base === undefined) {
      return findPackageJSON(specifier, base);
    }
    const baseUrl = String(base).startsWith("file:")
      ? String(base)
      : NodeURL.pathToFileURL(String(base)).href;
    return findPackageJSON(specifier, toBuiltinParentUrl(roots, baseUrl) ?? base);
  };

  const patchArgs = (file: unknown, args: unknown) =>
    withHooksPreload(roots, { hooksPath, execPath: process.execPath, file, args });
  const childProcess = process.getBuiltinModule("node:child_process") as unknown as Record<
    string,
    SpawnLike
  >;
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"] as const) {
    const original = childProcess[name];
    if (original !== undefined) childProcess[name] = wrapSpawnLike(original, patchArgs);
  }
  // ESM namespace imports of node:module and node:child_process see the patched functions.
  moduleExports.syncBuiltinESMExports();
  return roots;
}
