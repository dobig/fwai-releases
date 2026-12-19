import type { FwaiSyncEvent, FwaiSyncHold, FwaiSyncProblemKind } from "@t3tools/contracts";
import { getMessages, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { requestConfirmDialog } from "../../confirmDialog";

/** The folder's own repository: `""` per the contract, though a path may come as `.` or `./`. */
const isFolderRepo = (repo: string) => repo === "" || repo === "." || repo === "./";

export function problemKindLabel(kind: FwaiSyncProblemKind | undefined, resolve: MessageResolver) {
  switch (kind) {
    case "case-conflict":
      return resolve(msg`Names differ only in case`);
    case "absolute-symlink":
      return resolve(msg`Symlink to an absolute path`);
    case "permission-denied":
      return resolve(msg`Permission denied`);
    default:
      return resolve(msg({ context: "a cloud sync problem of no known kind" })`Other`);
  }
}

export function holdDescription(hold: FwaiSyncHold, resolve: MessageResolver): string {
  switch (hold.reason) {
    case "deletions":
      return resolve(
        msg`Many files were deleted at once. Sync waits until you confirm or undo the deletions.`,
      );
    case "git-local":
      return isFolderRepo(hold.repo)
        ? resolve(msg`A git command is running in this folder. Sync resumes when it ends.`)
        : resolve(
            msg`A git command is running in ${{ repo: hold.repo }} on this computer. Sync resumes when it ends.`,
          );
    case "git-cloud":
      return resolve(
        msg`A git command is running in the cloud environment. Sync resumes when it ends.`,
      );
  }
}

/** One line per event, in the language on screen; paths and messages stay as written. */
export function eventDescription(event: FwaiSyncEvent, resolve: MessageResolver): string {
  switch (event.type) {
    case "conflict-resolved":
      if (event.database === true) {
        return event.winner === "local"
          ? resolve(
              msg`The database ${{ path: event.path }} changed on both sides; this computer's version was kept with its journal. Check the app that uses it.`,
            )
          : resolve(
              msg`The database ${{ path: event.path }} changed on both sides; the cloud version was kept with its journal. Check the app that uses it.`,
            );
      }
      if (event.winner === "local") {
        return event.copy === undefined
          ? resolve(
              msg`${{ path: event.path }} changed on both sides; this computer's version was kept.`,
            )
          : resolve(
              msg`${{ path: event.path }} changed on both sides; this computer's version was kept and the cloud's saved for restoring.`,
            );
      }
      if (event.savedAs !== null) {
        return resolve(
          msg`${{ path: event.path }} changed on both sides; the cloud version was kept and yours saved as ${{ savedAs: event.savedAs }}.`,
        );
      }
      return event.copy === undefined
        ? resolve(msg`${{ path: event.path }} changed on both sides; the cloud version was kept.`)
        : resolve(
            msg`${{ path: event.path }} changed on both sides; the cloud version was kept and yours saved for restoring.`,
          );
    case "git-diverged": {
      const branches = event.savedBranches.map((saved) => saved.branch).join(", ") || "-";
      if (event.winner === "local") {
        return isFolderRepo(event.repo)
          ? resolve(
              msg`Git state diverged; this computer's was kept and the cloud's saved as ${{ branches }}.`,
            )
          : resolve(
              msg`Git state diverged in ${{ repo: event.repo }}; this computer's was kept and the cloud's saved as ${{ branches }}.`,
            );
      }
      return isFolderRepo(event.repo)
        ? resolve(
            msg`Git history diverged; the cloud's was kept and your branch tips saved as ${{ branches }}.`,
          )
        : resolve(
            msg`Git history diverged in ${{ repo: event.repo }}; the cloud's was kept and your branch tips saved as ${{ branches }}.`,
          );
    }
    case "deletions-held":
      return resolve(
        msg`${plural(
          { count: event.pending.deletions },
          {
            one: part`${{ count: event.pending.deletions }} deletion held for you to confirm.`,
            other: part`${{ count: event.pending.deletions }} deletions held for you to confirm.`,
          },
        )}`,
      );
    case "deletions-confirmed":
      return resolve(
        msg`${plural(
          { count: event.deletions },
          {
            one: part`${{ count: event.deletions }} deletion sent to the cloud.`,
            other: part`${{ count: event.deletions }} deletions sent to the cloud.`,
          },
        )}`,
      );
    case "deletions-discarded":
      return resolve(
        msg`${plural(
          { count: event.deletions },
          {
            one: part`${{ count: event.deletions }} deleted file brought back.`,
            other: part`${{ count: event.deletions }} deleted files brought back.`,
          },
        )}`,
      );
    case "problem":
      return resolve(msg`${{ path: event.path }} does not sync: ${{ message: event.message }}`);
  }
}

/** The app's confirmation dialog, or the browser's when none is mounted. */
export async function confirmSync(message: string, destructive = false): Promise<boolean> {
  return (
    (await requestConfirmDialog(message, { variant: destructive ? "destructive" : "default" })) ??
    window.confirm(message)
  );
}

export const errorText = async (error: unknown) =>
  error instanceof Error && error.message
    ? error.message
    : (await getMessages())(msg("Try again."));
