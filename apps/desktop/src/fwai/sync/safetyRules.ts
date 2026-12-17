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
    `The cloud has names that differ only in case next to "${problem.path}". This computer's folder ignores case, so it keeps only one of them; the other stays in the cloud.`,
  "absolute-symlink": (problem) =>
    `"${problem.path}" is a symlink to an absolute path, which means nothing on the other computer, so it is not synced.`,
  "permission-denied": (problem) =>
    `"${problem.path}" could not be read or written on ${problem.side === "local" ? "this computer" : "the cloud"} (permission denied).`,
  other: (problem) =>
    `"${problem.path}" did not sync on ${problem.side === "local" ? "this computer" : "the cloud"}: ${problem.error}`,
};

const classify = (problem: FwaiSyncProblem): FwaiSyncProblemKind => {
  const error = problem.error.toLowerCase();
  if (error.includes("target is absolute")) return "absolute-symlink";
  if (error.includes("permission denied")) return "permission-denied";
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
export const describeProblem = (problem: FwaiSyncProblem): FwaiSyncProblem => {
  const kind = classify(problem);
  return { ...problem, kind, message: PROBLEM_MESSAGES[kind](problem) };
};
