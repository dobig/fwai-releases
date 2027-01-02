// fwai: the server writes the skipped-checkpoint notice in English; clients show it translated.
// Other notices are the server's or an agent's own words and show as written.
import { CHECKPOINT_TOO_LARGE_NOTICE } from "@t3tools/contracts";
import { type M, msg } from "gt-i18n";

export function fwaiSystemNoticeText(message: string, resolve: M): string {
  return message === CHECKPOINT_TOO_LARGE_NOTICE
    ? resolve(
        msg(
          "Checkpoint skipped: over 256 MB of new data in a project folder. Its changes in this turn can't be shown as a diff, and a rewind may not restore it. To save checkpoints again, add large build or cache folders to .gitignore.",
        ),
      )
    : message;
}
