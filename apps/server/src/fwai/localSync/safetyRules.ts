import {
  FWAI_SYNC_DEFAULT_DELETION_GUARD,
  type FwaiSyncDeletionGuard,
  type FwaiSyncProblem,
  type FwaiSyncProblemKind,
} from "@t3tools/contracts";

/** Whether `deletions` of a folder holding `total` files must wait for the user. */
export const exceedsDeletionGuard = (
  deletions: number,
  total: number,
  guard: FwaiSyncDeletionGuard = FWAI_SYNC_DEFAULT_DELETION_GUARD,
) => {
  if (deletions === 0) return false;
  if (deletions > guard.maxCount) return true;
  return deletions >= guard.minCount && total > 0 && deletions / total > guard.maxFraction;
};

const PROBLEM_MESSAGES: Record<FwaiSyncProblemKind, (problem: FwaiSyncProblem) => string> = {
  "case-conflict": (problem) =>
    problem.path.includes(".git/refs/")
      ? `The cloud has git branches or tags whose names differ only in case next to "${problem.path}". This computer keeps only one of them, so its git sees the wrong commit for the other: rename one in the cloud (git branch -m).`
      : `The cloud has names that differ only in case next to "${problem.path}". This computer's folder ignores case, so it keeps only one of them; the other stays in the cloud.`,
  "absolute-symlink": (problem) =>
    `"${problem.path}" is a symlink to an absolute path, which means nothing on the other computer, so it is not synced.`,
  "permission-denied": (problem) =>
    `"${problem.path}" could not be read or written on ${problem.side === "local" ? "this computer" : "the cloud"} (permission denied).`,
  other: (problem) =>
    `"${problem.path}" did not sync on ${problem.side === "local" ? "this computer" : "the cloud"}: ${problem.error}`,
};

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/iu;
const WINDOWS_INVALID_CHARACTER = /[<>:"|?*\u0000-\u001f\\]/u;

/** Why Windows cannot hold a name the cloud (Linux) can, or null when it can. */
const windowsNameProblem = (path: string): string | null => {
  for (const segment of path.split("/")) {
    if (WINDOWS_RESERVED_NAME.test(segment)) return `"${segment}" is a reserved device name`;
    if (WINDOWS_INVALID_CHARACTER.test(segment))
      return `"${segment}" has a character Windows refuses`;
    if (/[. ]$/u.test(segment) && segment !== "." && segment !== "..") {
      return `"${segment}" ends with a dot or a space`;
    }
  }
  return null;
};

const PATH_TOO_LONG = ["filename or extension is too long", "file name too long", "path too long"];

/** Windows' limits on names and paths, which Mutagen reports as a plain write failure. */
const windowsMessage = (problem: FwaiSyncProblem): string | null => {
  if (problem.side !== "local") return null;
  const why = windowsNameProblem(problem.path);
  if (why !== null) {
    return `"${problem.path}" cannot exist on Windows (${why}), so it stays in the cloud only. Rename it there to sync it.`;
  }
  const error = problem.error.toLowerCase();
  if (PATH_TOO_LONG.some((text) => error.includes(text))) {
    return `"${problem.path}" is too long a path for this computer, so it stays in the cloud only. Shorten it, or turn on long paths in Windows.`;
  }
  return null;
};

const classify = (problem: FwaiSyncProblem): FwaiSyncProblemKind => {
  const error = problem.error.toLowerCase();
  if (error.includes("target is absolute")) return "absolute-symlink";
  if (error.includes("permission denied") || error.includes("access is denied")) {
    return "permission-denied";
  }
  // A case-insensitive volume refuses the second of two names that differ only in case.
  if (
    problem.side === "local" &&
    (error.includes("file exists") || error.includes("case") || error.includes("already exists"))
  ) {
    return "case-conflict";
  }
  return "other";
};

/** Adds a kind and a readable sentence to one of Mutagen's scan or transition problems. */
// oxlint-disable-next-line t3code/no-global-process-runtime -- the sync runtime is plain Node, outside Effect.
const HOST_PLATFORM = process.platform;

export const describeProblem = (
  problem: FwaiSyncProblem,
  platform: NodeJS.Platform = HOST_PLATFORM,
): FwaiSyncProblem => {
  // "other": a new kind would fail to decode in clients and cloud environments not yet updated.
  const windows = platform === "win32" ? windowsMessage(problem) : null;
  if (windows !== null) return { ...problem, kind: "other", message: windows };
  const kind = classify(problem);
  return { ...problem, kind, message: PROBLEM_MESSAGES[kind](problem) };
};
