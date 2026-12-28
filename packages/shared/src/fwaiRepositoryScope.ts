// fwai: which checkouts share one repository's git config, read from the filesystem so that
// sharing git reads between worktrees costs no git process.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

// Host drivers get no Path service; realPath resolves the `..` git writes in `commondir`.
const join = (base: string, relative: string) =>
  /^(?:[A-Za-z]:[\\/]|[\\/])/u.test(relative)
    ? relative
    : `${base.replace(/[\\/]+$/u, "")}/${relative}`;

// Section names are case-insensitive: `[includeIf "gitdir:…"]`.
const CONDITIONAL_INCLUDE = /^\s*\[\s*includeif\b/imu;

export interface RepositoryScope {
  /** Equal for checkouts that read the same repository config. */
  readonly key: string;
  /** The files git reads this checkout's repository config from. */
  readonly configFiles: ReadonlyArray<string>;
}

/**
 * The common git directory, or the worktree's own git directory when its config can differ from
 * its siblings': it has a `config.worktree`, or the repository config has an `includeIf`
 * (`gitdir:`, `onbranch:`). Null for a subfolder or a bare repository.
 */
export const resolveRepositoryScope = Effect.fnUntraced(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const dotGit = join(cwd, ".git");
  const info = yield* fileSystem.stat(dotGit).pipe(Effect.option);
  if (Option.isNone(info)) return null;
  let gitDir: string;
  if (info.value.type === "Directory") {
    gitDir = dotGit;
  } else if (info.value.type === "File") {
    const text = yield* fileSystem.readFileString(dotGit).pipe(Effect.option);
    const target = Option.isSome(text)
      ? /^gitdir: (.+)$/mu.exec(text.value)?.[1]?.trim()
      : undefined;
    if (target === undefined) return null;
    gitDir = join(cwd, target);
  } else {
    return null;
  }
  const commonDirText = yield* fileSystem
    .readFileString(join(gitDir, "commondir"))
    .pipe(Effect.option);
  const commonDir = Option.isSome(commonDirText)
    ? join(gitDir, commonDirText.value.trim())
    : gitDir;
  const commonConfig = join(commonDir, "config");
  const worktreeConfig = join(gitDir, "config.worktree");
  const hasWorktreeConfig = yield* fileSystem
    .exists(worktreeConfig)
    .pipe(Effect.orElseSucceed(() => true));
  const ownScope =
    hasWorktreeConfig ||
    (yield* fileSystem.readFileString(commonConfig).pipe(
      Effect.map((text) => CONDITIONAL_INCLUDE.test(text)),
      Effect.orElseSucceed(() => true),
    ));
  const configDir = ownScope ? gitDir : commonDir;
  const realConfigDir = yield* fileSystem
    .realPath(configDir)
    .pipe(Effect.orElseSucceed(() => configDir));
  return {
    // The main worktree's git directory is the common one, so its own config needs its own key.
    key: `${ownScope ? "worktree" : "common"}:${realConfigDir}`,
    configFiles: [commonConfig, worktreeConfig],
  } satisfies RepositoryScope;
});

/**
 * Changes whenever git rewrites one of the scope's config files, which it does on every write.
 * Null when a file cannot be read, so callers do not reuse anything.
 */
export const repositoryConfigStamp = Effect.fnUntraced(function* (scope: RepositoryScope) {
  const fileSystem = yield* FileSystem.FileSystem;
  const stamps = yield* Effect.forEach(scope.configFiles, (file) =>
    fileSystem.stat(file).pipe(
      Effect.map(({ type, mtime, size, ino }) =>
        Option.match(mtime, {
          onNone: () => null,
          onSome: (date) => `${type}:${date.getTime()}:${size}:${Option.getOrUndefined(ino)}`,
        }),
      ),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("missing")),
      Effect.orElseSucceed(() => null),
    ),
  );
  return stamps.includes(null) ? null : stamps.join("|");
});
