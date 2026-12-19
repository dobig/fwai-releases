// fwai: what the desktop's sync safety layer did, in an agent's terms: for a turn's sync context
// and for a `run_on_local` result.
import type { FwaiSyncEvent } from "@t3tools/contracts";

const MAX_LISTED = 10;

const isFolderRepo = (repo: string) => repo === "" || repo === "." || repo === "./";

type Settled = Extract<FwaiSyncEvent, { type: "conflict-resolved" }>;

const settledLine = (event: Settled) => {
  const database = event.database === true ? ", a SQLite database whose journal went with it" : "";
  if (event.winner === "local") {
    return event.copy === undefined
      ? `  - ${event.path} (the user's computer's version stays${database})`
      : `  - ${event.path} (the user's computer's version stays${database}; the version here was saved outside the folder)`;
  }
  if (event.savedAs !== null) return `  - ${event.path} (user's version: ${event.savedAs})`;
  return `  - ${event.path} (the version here stays${database}; the user's version was saved outside the folder)`;
};

export const syncEventLines = (events: ReadonlyArray<FwaiSyncEvent>): Array<string> => {
  const lines: Array<string> = [];
  const settled = events.flatMap((event) =>
    event.type === "conflict-resolved" &&
    (event.savedAs !== null || event.copy !== undefined || event.winner === "local")
      ? [event]
      : [],
  );
  if (settled.length > 0) {
    lines.push(
      `- Both sides changed these files; one version stays and the other was kept (compare them before relying on either):`,
      ...settled.slice(0, MAX_LISTED).map(settledLine),
      ...(settled.length > MAX_LISTED ? [`  - …and ${settled.length - MAX_LISTED} more`] : []),
    );
  }
  for (const event of events) {
    if (event.type === "git-diverged") {
      const branches = event.savedBranches.map((saved) => saved.branch).join(", ");
      const where = isFolderRepo(event.repo) ? "this repository" : event.repo;
      lines.push(
        event.winner === "local"
          ? `- Both sides changed git state in ${where}; the user's computer's history stays${branches === "" ? "" : `, and what this environment had is on ${branches}`}.`
          : `- Both sides committed in ${where}; the history here won${branches === "" ? "" : `, and the user's local commits are on ${branches}`}.`,
      );
    } else if (event.type === "deletions-held") {
      lines.push(
        `- The user deleted ${event.pending.deletions} files on their computer; sync is holding those deletions until they confirm, so the files are still here.`,
      );
    }
  }
  return lines;
};
