import { CheckpointRef, type VcsError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type * as VcsDriver from "./VcsDriver.ts";

interface Git {
  readonly execute: VcsDriver.VcsDriver["Service"]["execute"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly longPaths: ReadonlyArray<string>;
}

export const listCheckpointRefs =
  ({ execute }: Pick<Git, "execute">): VcsDriver.VcsCheckpointOps["listCheckpointRefs"] =>
  ({ cwd, prefix }) =>
    execute({
      operation: "GitVcsDriver.checkpoints.listCheckpointRefs",
      cwd,
      args: ["for-each-ref", "--format=%(committerdate:unix) %(refname)", `${prefix}*`],
      // A cut-off list would pass for one without the ref the caller looks for.
      outputMode: "error",
    }).pipe(
      Effect.map(({ stdout }) =>
        stdout
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => {
            const space = line.indexOf(" ");
            return {
              checkpointRef: CheckpointRef.make(line.slice(space + 1)),
              committedAtSeconds: Number(line.slice(0, space)),
            };
          }),
      ),
    );

export const makeSaveIndex = (
  git: Git & {
    readonly listSubmodules: (cwd: string) => Effect.Effect<ReadonlyArray<string>, VcsError>;
  },
) => {
  const { execute, fileSystem, path, longPaths } = git;
  const operation = "GitVcsDriver.checkpoints.saveIndex";
  const saveOwnIndex = Effect.fnUntraced(
    function* (cwd: string) {
      const located = yield* execute({
        operation,
        cwd,
        args: ["rev-parse", "--git-path", "index"],
      });
      const index = path.resolve(
        yield* fileSystem.realPath(cwd),
        located.stdout.replace(/\n$/, ""),
      );
      const directory = yield* Effect.acquireRelease(
        fileSystem.makeTempDirectory({ directory: path.dirname(index), prefix: "t3-index-" }),
        (created) =>
          fileSystem.remove(created, { recursive: true }).pipe(Effect.ignore({ log: "Warn" })),
      );
      // The file keeps what a tree cannot: conflicts, intent-to-add and entry flags.
      const copy = path.join(directory, "index");
      const mtime = yield* Effect.fromOption((yield* fileSystem.stat(index)).mtime);
      yield* fileSystem.copyFile(index, copy);
      // Git's racy-entry check needs a copy no newer than the original.
      const at = Math.floor(mtime.getTime() / 1000);
      yield* fileSystem.utimes(copy, at, at);
      // The shared half of a split index can expire while the copy still needs it.
      yield* execute({
        operation,
        cwd,
        args: [...longPaths, "-c", "core.splitIndex=false", "update-index", "--no-split-index"],
        env: { GIT_INDEX_FILE: copy },
      });
      const lock = `${index}.lock`;
      // Hold Git's own lock, so a Git command running now is not overwritten.
      const putBack = Effect.acquireUseRelease(
        fileSystem.writeFileString(lock, "", { flag: "wx" }),
        () => fileSystem.rename(copy, index),
        () => fileSystem.remove(lock, { force: true }).pipe(Effect.ignore),
      ).pipe(
        Effect.catch((cause) => Effect.logWarning("Could not put staging back", { cwd, cause })),
      );
      return putBack;
    },
    (effect, cwd) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not save staging before a rewind", { cwd, cause }).pipe(
            Effect.as(Effect.void),
          ),
        ),
      ),
  );
  const saveIndex: VcsDriver.VcsCheckpointOps["saveIndex"] = Effect.fn(
    "GitVcsDriver.checkpoints.saveIndex",
  )(function* (cwd) {
    const submodules = yield* git.listSubmodules(cwd).pipe(Effect.orElseSucceed(() => []));
    const putBack = yield* Effect.forEach([...submodules, cwd], (folder) =>
      folder === cwd ? saveOwnIndex(folder) : saveIndex(folder),
    );
    return Effect.all(putBack, { discard: true });
  });
  return saveIndex;
};

const isGitMetadataFile = (entry: string) => /(?:^|\/)\.git[^/]*$/i.test(entry);

interface PrepareInput {
  readonly operation: string;
  readonly cwd: string;
  readonly commitOid: string;
  /** Pathspecs of the folders below `cwd` the restore leaves out. */
  readonly excludes: ReadonlyArray<string>;
  readonly timeoutMs: number;
}

/**
 * Readies the index for `git restore --source <commit> --worktree --staged`, which writes every
 * path whose index entry differs from the commit and deletes every indexed path the commit lacks.
 * True when it changed the index, which a failed restore must then reset.
 */
export const prepareIndexForRestore = (git: Git, input: PrepareInput) =>
  Effect.suspend(() => {
    const state = { changed: false };
    return prepare(git, input, state).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && state.changed
          ? git
              .execute({
                operation: input.operation,
                cwd: input.cwd,
                args: [...git.longPaths, "reset", "--quiet", "--", ".", ...input.excludes],
              })
              .pipe(Effect.ignore)
          : Effect.void,
      ),
      Effect.map(() => state.changed),
    );
  });

const prepare = Effect.fnUntraced(function* (
  git: Git,
  input: PrepareInput,
  state: { changed: boolean },
) {
  const { execute, fileSystem, path, longPaths } = git;
  const { operation, cwd, commitOid } = input;
  const scope = [".", ...input.excludes];

  // A local file the checkpoint's ignore rules hid is not in it, so the restore would delete it
  // once the turn staged it, say after dropping its rule. Unstaged, it stays like any ignored file.
  const added = yield* execute({
    operation,
    cwd,
    args: [
      "diff-index",
      "--cached",
      "--relative",
      "--no-renames",
      "--diff-filter=A",
      "-z",
      commitOid,
      "--",
      ...scope,
    ],
  });
  const fields = added.stdout.split("\0");
  const addedPaths = new Set<string>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const entry = fields[index + 1]!;
    // A new submodule is the restore's, and a new .gitignore must go or clean would apply it.
    if (fields[index]!.split(" ")[1] === "160000" || isGitMetadataFile(entry)) continue;
    addedPaths.add(entry);
  }
  if (addedPaths.size > 0) {
    const ignoreFiles = [":(glob,icase)**/.gitignore", ...input.excludes];
    const rulesChanged = yield* execute({
      operation,
      cwd,
      args: [
        ...longPaths,
        "diff-index",
        "--no-renames",
        "--name-only",
        "-z",
        commitOid,
        "--",
        ...ignoreFiles,
      ],
      maxOutputBytes: 1,
      outputMode: "truncate",
    });
    // Git reads ignore rules from the worktree, so it tells them apart once the rules are restored.
    if (rulesChanged.stdout.length > 0 || rulesChanged.stdoutTruncated) {
      yield* execute({
        operation,
        cwd,
        args: [
          ...longPaths,
          "restore",
          "--source",
          commitOid,
          "--worktree",
          "--staged",
          "--",
          ...ignoreFiles,
        ],
      });
      state.changed = true;
    }
    const ignored = yield* execute({
      operation,
      cwd,
      args: [
        ...longPaths,
        "ls-files",
        "--cached",
        "--ignored",
        "--exclude-standard",
        "-z",
        "--",
        ...scope,
      ],
    });
    let unstage = ignored.stdout.split("\0").filter((entry) => addedPaths.has(entry));
    if (unstage.length > 0) {
      // One HEAD tracked at the capture but the checkpoint lacks was deleted: this one is the turn's.
      const deleted = yield* execute({
        operation,
        cwd,
        args: [
          "diff-tree",
          "-r",
          "-z",
          "--no-renames",
          "--name-only",
          "--diff-filter=D",
          "--relative",
          `${commitOid}^1`,
          commitOid,
          "--",
          ...scope,
        ],
        // A checkpoint taken before the first commit has no parent.
        allowNonZeroExit: true,
      });
      const gone = new Set(deleted.exitCode === 0 ? deleted.stdout.split("\0") : []);
      unstage = unstage.filter((entry) => !gone.has(entry));
    }
    if (unstage.length > 0) {
      yield* execute({
        operation,
        cwd,
        args: [...longPaths, "update-index", "--force-remove", "-z", "--stdin"],
        stdin: unstage.map((entry) => `${entry}\0`).join(""),
      });
      state.changed = true;
    }
  }

  // Git converts line endings when it writes, so the restore would rewrite files nobody touched.
  // Staged with their stat, they match the commit and the restore passes over them. Their times
  // only pick them: adding hashes the content, so a file that differs is still written.
  const listed = yield* Effect.all(
    [
      execute({
        operation,
        cwd,
        args: [
          ...longPaths,
          "ls-files",
          "--others",
          "--exclude-standard",
          "--modified",
          "-z",
          "--",
          ...scope,
        ],
      }),
      execute({
        operation,
        cwd,
        args: ["-c", "log.showSignature=false", "show", "-s", "--format=%ct", commitOid],
      }),
      execute({ operation, cwd, args: ["rev-parse", "--show-prefix"] }),
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.option);
  if (Option.isNone(listed)) return;
  const [files, committed, located] = listed.value;
  // Seconds only: anything changed after the capture's second is taken as changed by the turn.
  const capturedBefore = (Number(committed.stdout.trim()) + 1) * 1000;
  const prefix = located.stdout.replace(/\n$/, "");
  const candidates = yield* Effect.filter(
    // cat-file reads one path per line.
    [...new Set(files.stdout.split("\0"))].filter((entry) => entry !== "" && !/[\r\n]/.test(entry)),
    (entry) =>
      fileSystem.lstat(path.join(cwd, entry)).pipe(
        Effect.map(
          (info) =>
            info.type === "File" &&
            Option.exists(info.mtime, (mtime) => mtime.getTime() < capturedBefore),
        ),
        Effect.orElseSucceed(() => false),
      ),
    { concurrency: 32 },
  );
  if (candidates.length === 0) return;
  // Only files the checkpoint has: the restore deletes any other the index lists.
  const types = yield* execute({
    operation,
    cwd,
    args: ["cat-file", "--batch-check=%(objecttype)"],
    stdin: candidates.map((entry) => `${commitOid}:${prefix}${entry}\n`).join(""),
  }).pipe(
    Effect.map(({ stdout }) => stdout.split("\n")),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const untouched = candidates.filter((_, index) => types[index] === "blob");
  if (untouched.length === 0) return;
  const staged = yield* execute({
    operation,
    cwd,
    args: [
      ...longPaths,
      "-c",
      "core.safecrlf=false",
      "update-index",
      "--add",
      "--replace",
      "-z",
      "--stdin",
    ],
    stdin: untouched.map((entry) => `${entry}\0`).join(""),
    allowNonZeroExit: true,
    // It runs the clean filters. A timeout fails the restore: on Windows the stopped Git leaves the
    // index locked, so writing the files could not work either.
    timeoutMs: input.timeoutMs,
  }).pipe(
    Effect.map(({ exitCode }) => exitCode === 0),
    Effect.catchIf(
      (error) => error._tag !== "VcsProcessTimeoutError",
      () => Effect.succeed(false),
    ),
  );
  if (staged) state.changed = true;
});
