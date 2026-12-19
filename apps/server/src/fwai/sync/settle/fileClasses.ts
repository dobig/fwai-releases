// fwai: the one place cloud sync knows about particular tools' files. Every conflict
// settles by the same precedence chain; a file's class only says how to compare two versions,
// whether one supersedes the other, which files move together and what happens to a loser.
import type { FwaiSyncLoserHandling } from "@t3tools/contracts";

export type FileClass = "authored" | "derived" | "git-index" | "git-ref" | "git-state" | "sqlite";

/**
 * Never synced: one machine's locks and scratch files, and git bookkeeping only the cloud's
 * server writes (checkpoints, status refreshes). Synced, a lock stops the other side's tool.
 */
export const FWAI_SYNC_EPHEMERAL_IGNORES: ReadonlyArray<string> = [
  ".git/**/*.lock",
  "**/.git/**/*.lock",
  ".*.swp",
  ".*.swo",
  ".#*",
  "*.pid",
  "*.sock",
  "*-shm",
  ".fwai-swap-*",
  ".git/refs/t3",
  "**/.git/refs/t3",
  ".git/refs/t3code",
  "**/.git/refs/t3code",
  ".git/t3-checkpoint-index*",
  "**/.git/t3-checkpoint-index*",
  ".git/index.t3-refresh*",
  "**/.git/index.t3-refresh*",
  ".git/objects/tmp_objdir-t3*",
  "**/.git/objects/tmp_objdir-t3*",
];

/** Bumped whenever `FWAI_SYNC_EPHEMERAL_IGNORES` changes: older sessions are recreated. */
export const FWAI_SYNC_IGNORES_VERSION = "2";

/** Files git rebuilds or only logs: a losing version is dropped. */
const GIT_DERIVED = new Set(["FETCH_HEAD", "ORIG_HEAD"]);
/** A merge, rebase or cherry-pick in progress: these follow the repository's HEAD. */
const GIT_STATE_FILES = [
  "MERGE_HEAD",
  "MERGE_MSG",
  "MERGE_MODE",
  "MERGE_RR",
  "AUTO_MERGE",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "SQUASH_MSG",
  "BISECT_LOG",
] as const;
const GIT_STATE = new Set<string>(GIT_STATE_FILES);
const GIT_STATE_FOLDERS = ["rebase-merge", "rebase-apply", "sequencer"] as const;

/** A repository's merge, rebase and cherry-pick state, relative to the binding. */
export const gitStateEntries = (repo: string) => ({
  files: GIT_STATE_FILES.map((name) => `${gitDirPath(repo)}/${name}`),
  folders: GIT_STATE_FOLDERS.map((name) => `${gitDirPath(repo)}/${name}`),
});

const SQLITE_FILE = /\.(?:sqlite3?|db)$/i;
const SQLITE_MEMBER = /^(.+\.(?:sqlite3?|db))-(wal|journal)$/i;

/** A database and the journals that only make sense with it. */
export const sqliteMembers = (database: string) => [
  database,
  `${database}-wal`,
  `${database}-journal`,
];

export interface Classified {
  readonly class: FileClass;
  /** Files settled together follow this one: the repository's `HEAD`, or the database file. */
  readonly group: string | null;
  /** For git: the repository's folder relative to the binding ("" for the folder itself). */
  readonly repo: string | null;
}

const splitGit = (relative: string) => {
  const segments = relative.split("/");
  const index = segments.indexOf(".git");
  if (index < 0) return null;
  return { repo: segments.slice(0, index).join("/"), inside: segments.slice(index + 1).join("/") };
};

/** The repository a path inside `.git` belongs to (`""` for the folder's own), or null. */
export const gitRepoOf = (relative: string) => splitGit(relative)?.repo ?? null;

export const gitDirPath = (repo: string) => (repo === "" ? ".git" : `${repo}/.git`);

export const classify = (relative: string): Classified => {
  const git = splitGit(relative);
  if (git !== null) {
    const { repo, inside } = git;
    const group = `${gitDirPath(repo)}/HEAD`;
    if (inside === "index") return { class: "git-index", group, repo };
    if (inside === "HEAD" || inside === "packed-refs" || inside.startsWith("refs/")) {
      return { class: "git-ref", group, repo };
    }
    if (
      GIT_STATE.has(inside) ||
      GIT_STATE_FOLDERS.some((folder) => inside === folder || inside.startsWith(`${folder}/`))
    ) {
      return { class: "git-state", group, repo };
    }
    if (GIT_DERIVED.has(inside) || inside.startsWith("logs/")) {
      return { class: "derived", group: null, repo };
    }
    return { class: "authored", group: null, repo };
  }
  const member = SQLITE_MEMBER.exec(relative);
  if (member !== null) return { class: "sqlite", group: member[1]!, repo: null };
  if (SQLITE_FILE.test(relative)) {
    return { class: "sqlite", group: relative, repo: null };
  }
  return { class: "authored", group: null, repo: null };
};

/** What happens to the version that loses. */
export const loserHandling = (classified: Classified): FwaiSyncLoserHandling => {
  switch (classified.class) {
    case "derived":
    case "git-state":
      return "drop";
    case "git-ref":
      return "git-ref";
    case "git-index":
      return "git-index";
    case "authored":
    case "sqlite":
      return "copy";
  }
};
