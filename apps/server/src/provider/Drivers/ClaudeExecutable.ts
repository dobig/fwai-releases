// oxlint-disable effecttsgo/node-builtin-import -- resolves Windows launcher shims with win32 path rules and synchronous reads on any host OS
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Node 20.12+ cannot spawn Windows launcher scripts without a shell; the SDK cannot use these as executables. */
const WINDOWS_SHIM_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat", ".ps1"]);

export const isWindowsClaudeLauncherShimPath = (filePath: string): boolean =>
  WINDOWS_SHIM_EXTENSIONS.has(NodePath.win32.extname(filePath).toLowerCase());

/**
 * npm: new packages provide bin/claude.exe; older ones need a JavaScript runtime for cli.js.
 * WinGet: Links\claude.cmd forwards to the package's native executable under ..\Packages.
 */
const PACKAGE_ENTRY_CANDIDATES = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli.js"],
  ["..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe"],
] as const;

/**
 * pnpm installs global packages under a content-hashed directory, so only its launcher
 * records where the package lives: a line `@"%~dp0\..\global\v11\<hash>\node_modules\...\claude.exe"  %*`.
 */
const PNPM_LAUNCHER_TARGET = /^@"%~dp0\\([^"%\r\n]+)"[ \t]+%\*[ \t]*\r?$/m;
const CLAUDE_PACKAGE_EXECUTABLE_SUFFIX =
  "\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";

function readLauncherTarget(shimPath: string): string | undefined {
  let contents: string;
  try {
    contents = NodeFS.readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const target = PNPM_LAUNCHER_TARGET.exec(contents)?.[1];
  if (target === undefined) return undefined;
  const executable = NodePath.win32.join(NodePath.win32.dirname(shimPath), target);
  return executable.toLowerCase().endsWith(CLAUDE_PACKAGE_EXECUTABLE_SUFFIX)
    ? executable
    : undefined;
}

export type ExecutableFileCheck = (filePath: string) => boolean;
export type LauncherShimRead = (filePath: string) => string | undefined;

function isExistingFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readTextFile(filePath: string): string | undefined {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

export const ClaudeExecutableFileCheck = Context.Reference<ExecutableFileCheck>(
  "server/provider/Drivers/ClaudeExecutableFileCheck",
  {
    defaultValue: () => isExistingFile,
  },
);

export const ClaudeLauncherShimRead = Context.Reference<LauncherShimRead>(
  "server/provider/Drivers/ClaudeLauncherShimRead",
  {
    defaultValue: () => readTextFile,
  },
);

// npm writes `"%dp0%\..."`, pnpm and yarn `"%~dp0\..."`, and their .ps1 shims `"$basedir/..."`.
const SHIM_TARGET_PATTERN = /"(?:%~?dp0%?|\$basedir)[\\/]([^"]+)"/gi;

/** The script or binary a package-manager shim launches, skipping the node.exe it may run it with. */
const shimTargets = (shimPath: string, content: string): ReadonlyArray<string> => {
  const shimDirectory = NodePath.win32.dirname(shimPath);
  return [...content.matchAll(SHIM_TARGET_PATTERN)].flatMap(([, relative]) => {
    const target = NodePath.win32.join(shimDirectory, relative!);
    const extension = NodePath.win32.extname(target).toLowerCase();
    const isEntry =
      (extension === ".exe" || extension === ".js") &&
      NodePath.win32.basename(target).toLowerCase() !== "node.exe";
    return isEntry ? [target] : [];
  });
};

const resolveOnWindows = Effect.fn("resolveClaudeSdkExecutablePath.windows")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const resolveExecutable = yield* SpawnExecutableResolution;
  const isFile = yield* ClaudeExecutableFileCheck;
  const readShim = yield* ClaudeLauncherShimRead;
  const resolved =
    (yield* Effect.promise(async () => resolveExecutable(binaryPath, "win32", environment))) ??
    binaryPath;
  if (!isWindowsClaudeLauncherShimPath(resolved)) {
    return { executablePath: resolved };
  }

  const shimContent = readShim(resolved);
  const shimDirectory = NodePath.win32.dirname(resolved);
  const candidates = [
    ...(shimContent === undefined ? [] : shimTargets(resolved, shimContent)),
    ...[readLauncherTarget(resolved) ?? []].flat(), // fwai: upstream's pnpm global target
    ...PACKAGE_ENTRY_CANDIDATES.map((segments) => NodePath.win32.join(shimDirectory, ...segments)),
  ];
  const entry = candidates.find(isFile);
  return entry === undefined
    ? { executablePath: binaryPath, unlaunchableShim: resolved }
    : { executablePath: entry };
});

/** On Windows the SDK skips shell and PATH/PATHEXT lookup: bare names and .cmd shims fail. */
export const resolveClaudeSdkExecutablePath = Effect.fn("resolveClaudeSdkExecutablePath")(
  function* (binaryPath: string, environment: NodeJS.ProcessEnv): Effect.fn.Return<string> {
    if ((yield* HostProcess.Platform) !== "win32") {
      return binaryPath;
    }
    const resolution = yield* resolveOnWindows(binaryPath, environment);
    if (resolution.unlaunchableShim !== undefined) {
      yield* Effect.logWarning(
        "Claude launcher shim resolved but no package entry was found for it; the Claude Agent SDK cannot spawn launcher scripts directly.",
        { binaryPath, resolvedShimPath: resolution.unlaunchableShim },
      );
    }
    return resolution.executablePath;
  },
);

/** The Windows launcher script `binaryPath` resolves to when no spawnable entry was found behind it. */
export const findUnlaunchableClaudeShim = Effect.fn("findUnlaunchableClaudeShim")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<string | undefined> {
  if ((yield* HostProcess.Platform) !== "win32") {
    return undefined;
  }
  return (yield* resolveOnWindows(binaryPath, environment)).unlaunchableShim;
});

/**
 * Returns an effect reading the real path of the installed Claude binary.
 * Updates repoint the installed link to a new version file, so comparing this
 * detects when a live CLI process was started from an older version.
 */
export const claudeProgramReader = Effect.fn("claudeProgramReader")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Effect.Effect<string | undefined>> {
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  return Effect.promise(async () => {
    try {
      const resolved = await resolveExecutable(binaryPath, platform, environment);
      return resolved === undefined ? undefined : await NodeFS.promises.realpath(resolved);
    } catch {
      return undefined;
    }
  });
});

/**
 * Reports whether an update replaced the program a live CLI process started
 * from. An unreadable path on either side reports no update.
 */
export const claudeProgramWasReplaced = (
  startedFrom: string | undefined,
  now: string | undefined,
): boolean => startedFrom !== undefined && now !== undefined && startedFrom !== now;
