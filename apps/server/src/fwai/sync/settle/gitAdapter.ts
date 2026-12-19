// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Runs the git CLI on synced repositories from plain Node code on both sides.
// fwai: what cloud sync asks git about a synced repository. Every answer degrades to null
// when git is missing or refuses, and the precedence chain then falls through to its next rule.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const GIT_TIMEOUT_MS = 20_000;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const CONFLICT_REF_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

const gitEnv = (extra: Record<string, string>) => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...extra };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) {
    if (!(key in extra)) delete env[key];
  }
  return env;
};

const git = (
  gitDir: string,
  args: ReadonlyArray<string>,
  options: { readonly env?: Record<string, string>; readonly input?: string } = {},
): Promise<{ readonly code: number; readonly stdout: Buffer }> =>
  new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      "git",
      [`--git-dir=${gitDir}`, ...args],
      {
        env: gitEnv(options.env ?? {}),
        encoding: "buffer",
        maxBuffer: 256 * 1024 * 1024,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : Number.NaN;
        resolve({ code, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "") });
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });

/** Runs `use` with `bytes` written to a private temp file, removed after. */
const withTempIndex = async <A>(bytes: Uint8Array, use: (path: string) => Promise<A>) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-index-"));
  const path = NodePath.join(dir, "index");
  try {
    NodeFS.writeFileSync(path, bytes, { mode: 0o600 });
    return await use(path);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

/** `git ls-files -s -v --sparse -z` of an index's bytes; null when git cannot read it. */
const listIndex = async (gitDir: string, bytes: Uint8Array) =>
  withTempIndex(bytes, async (path) => {
    const env = { GIT_INDEX_FILE: path };
    const sparse = await git(gitDir, ["ls-files", "-s", "-v", "--sparse", "-z"], { env });
    if (sparse.code === 0) return sparse.stdout;
    // Before git 2.35 there is no `--sparse`; a sparse index is then unreadable anyway.
    const plain = await git(gitDir, ["ls-files", "-s", "-v", "-z"], { env });
    return plain.code === 0 ? plain.stdout : null;
  });

/**
 * The index's entries (mode, object, stage, flags, path), hashed without their stat data: a
 * `git status` refreshing stat on either side does not change it. Null when git cannot read it.
 */
export const canonicalIndexHash = async (gitDir: string, bytes: Uint8Array) => {
  const listed = await listIndex(gitDir, bytes);
  return listed === null
    ? null
    : `index:${NodeCrypto.createHash("sha1").update(listed).digest("hex")}`;
};

const objectsOf = (listed: Buffer) =>
  listed
    .toString("utf8")
    .split("\u0000")
    .filter((line) => line.length > 0)
    .map((line) => line.slice(2).split(" "))
    .filter((parts) => parts[0] !== "160000" && parts[1] !== undefined && SHA.test(parts[1]))
    .map((parts) => parts[1]!);

/** Objects this repository lacks among `shas` (`git cat-file --batch-check`); null on failure. */
const missingObjects = async (gitDir: string, shas: ReadonlyArray<string>) => {
  if (shas.length === 0) return [];
  const checked = await git(gitDir, ["cat-file", "--batch-check"], {
    input: `${[...new Set(shas)].join("\n")}\n`,
  });
  if (checked.code !== 0) return null;
  return checked.stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line.endsWith(" missing"))
    .map((line) => line.split(" ")[0]!);
};

/**
 * Why this repository cannot take `bytes` as its version of a `.git` file, or null when it can:
 * an index needs its shared index and every blob it stages, a ref every commit it names.
 */
export const gitWriteRefusal = async (
  gitDir: string,
  inside: string,
  bytes: Uint8Array,
): Promise<string | null> => {
  if (inside === "index") {
    const listed = await listIndex(gitDir, bytes);
    if (listed === null) return "the index or its shared index is not readable here yet";
    const missing = await missingObjects(gitDir, objectsOf(listed));
    if (missing === null) return "git could not check the index's objects";
    return missing.length === 0
      ? null
      : `${missing.length} objects the index stages are not here yet`;
  }
  const shas = bytes
    .toString()
    .split("\n")
    .map((line) => line.trim().replace(/^\^/, "").split(" ")[0] ?? "")
    .filter((value) => SHA.test(value));
  const missing = await missingObjects(gitDir, shas);
  if (missing === null) return "git could not check the ref's commits";
  return missing.length === 0 ? null : `commits the ref names are not here yet`;
};

/** The commit a ref file names, or null for a symbolic ref or anything else. */
export const refCommit = (bytes: Uint8Array | null) => {
  if (bytes === null) return null;
  const value = Buffer.from(bytes).toString("utf8").trim();
  return SHA.test(value) ? value : null;
};

/**
 * The commit `sha` names, peeling an annotated tag; null for anything else (a tree, a blob, an
 * object not here). Only a commit may become a branch or be ordered by ancestry.
 */
export const peelCommit = async (gitDir: string, sha: string) => {
  if (!SHA.test(sha)) return null;
  const peeled = await git(gitDir, ["rev-parse", "--verify", "-q", `${sha}^{commit}`]);
  const commit = peeled.stdout.toString("utf8").trim();
  return peeled.code === 0 && SHA.test(commit) ? commit : null;
};

/** Whether `ancestor` is reachable from `descendant`; null when git cannot tell (objects missing). */
export const isAncestor = async (gitDir: string, ancestor: string, descendant: string) => {
  const missing = await missingObjects(gitDir, [ancestor, descendant]);
  if (missing === null || missing.length > 0) return null;
  const result = await git(gitDir, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return result.code === 0 ? true : result.code === 1 ? false : null;
};

const pad = (value: number) => String(value).padStart(2, "0");

/** Local time, `20261213-101500`: what the user sees in a branch name. */
const conflictStamp = (date: Date) =>
  `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;

const branchSafe = (value: string) =>
  value
    .replace(/[^A-Za-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^[-/]+|[-/]+$/g, "") || "branch";

/** Keeps `commit` as `fwai-conflict/<name>-<device>-<stamp>`; returns the branch. */
export const saveConflictBranch = (input: {
  readonly gitDir: string;
  readonly name: string;
  readonly commit: string;
  readonly device: string;
  readonly now: Date;
}) => {
  const stamp = conflictStamp(input.now);
  const base = `fwai-conflict/${branchSafe(input.name)}-${input.device}-${stamp}`;
  let branch = base;
  for (
    let attempt = 2;
    NodeFS.existsSync(NodePath.join(input.gitDir, "refs", "heads", ...branch.split("/")));
    attempt++
  ) {
    branch = `${base}-${attempt}`;
  }
  const refPath = NodePath.join(input.gitDir, "refs", "heads", ...branch.split("/"));
  NodeFS.mkdirSync(NodePath.dirname(refPath), { recursive: true });
  NodeFS.writeFileSync(refPath, `${input.commit}\n`);
  return branch;
};

/**
 * Keeps what a losing index staged: its tree, committed on top of HEAD, as a `fwai-conflict/*`
 * branch. Null when it staged nothing new, or git cannot write it (objects missing).
 */
export const saveIndexBranch = async (input: {
  readonly gitDir: string;
  readonly bytes: Uint8Array;
  readonly device: string;
  readonly now: Date;
}) =>
  withTempIndex(input.bytes, async (path) => {
    const tree = await git(input.gitDir, ["write-tree"], { env: { GIT_INDEX_FILE: path } });
    const treeId = tree.stdout.toString("utf8").trim();
    if (tree.code !== 0 || !SHA.test(treeId)) return null;
    // An index matching a recent commit staged nothing (a stale index from before a pull).
    const recent = await git(input.gitDir, ["log", "-n", "50", "--format=%T", "HEAD"]);
    if (recent.code === 0 && recent.stdout.toString("utf8").split("\n").includes(treeId)) {
      return null;
    }
    const head = await git(input.gitDir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    const parent = head.stdout.toString("utf8").trim();
    const identity = {
      GIT_AUTHOR_NAME: "fwai sync",
      GIT_AUTHOR_EMAIL: "sync@fwai.invalid",
      GIT_COMMITTER_NAME: "fwai sync",
      GIT_COMMITTER_EMAIL: "sync@fwai.invalid",
    };
    const commit = await git(
      input.gitDir,
      [
        "commit-tree",
        treeId,
        ...(head.code === 0 && SHA.test(parent) ? ["-p", parent] : []),
        "-m",
        "fwai: staged changes kept from a sync conflict",
      ],
      { env: identity },
    );
    const commitId = commit.stdout.toString("utf8").trim();
    if (commit.code !== 0 || !SHA.test(commitId)) return null;
    return {
      branch: saveConflictBranch({
        gitDir: input.gitDir,
        name: "index",
        commit: commitId,
        device: input.device,
        now: input.now,
      }),
      commit: commitId,
    };
  });

const BRANCH_STAMP = /-(\d{8})-(\d{6})(?:-\d+)?$/;

/** Deletes `fwai-conflict/*` branches whose stamp is older than `maxAgeMs`; returns them. */
export const pruneConflictBranches = async (
  gitDir: string,
  now: Date,
  maxAgeMs = CONFLICT_REF_MAX_AGE_MS,
) => {
  const listed = await git(gitDir, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/heads/fwai-conflict/",
  ]);
  if (listed.code !== 0) return [];
  // A branch someone has checked out stays, however old.
  const head = await git(gitDir, ["symbolic-ref", "-q", "HEAD"]);
  const checkedOut = head.code === 0 ? head.stdout.toString("utf8").trim() : null;
  const pruned: Array<string> = [];
  for (const ref of listed.stdout.toString("utf8").split("\n").filter(Boolean)) {
    if (ref === checkedOut) continue;
    const match = BRANCH_STAMP.exec(ref);
    if (match === null) continue;
    const [day, time] = [match[1]!, match[2]!];
    const at = new Date(
      Number(day.slice(0, 4)),
      Number(day.slice(4, 6)) - 1,
      Number(day.slice(6, 8)),
      Number(time.slice(0, 2)),
      Number(time.slice(2, 4)),
      Number(time.slice(4, 6)),
    ).getTime();
    if (!Number.isFinite(at) || now.getTime() - at < maxAgeMs) continue;
    const removed = await git(gitDir, ["update-ref", "-d", ref]);
    if (removed.code === 0) pruned.push(ref);
  }
  return pruned;
};
