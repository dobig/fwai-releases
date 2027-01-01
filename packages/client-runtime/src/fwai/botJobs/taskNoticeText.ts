// fwai: the notices about delegated tasks, in the reader's language. The server writes them in
// English (`delegatedCompletionNotification`, `DelegatedTaskQuestionReactor`, `taskApprovalWake`);
// anything it may write differently stays as it is.
import type { OrchestrationV2Notification } from "@t3tools/contracts";
import { type M, msg } from "gt-i18n";

const ONE =
  /^Delegated task(?: "(.+)")? (finished|failed|stopped|has a question|asks for permission)$/su;
/** `taskApprovalWake`: only the user can answer; sent as fwai's own notice, not the task's. */
const WAITS = /^(Delegated task|Thread)(?: "(.+)")? waits for you$/su;
const waits = (what: string, title: string | undefined) =>
  what === "Thread"
    ? title === undefined
      ? msg("Thread waits for you")
      : msg`Thread "${{ title }}" waits for you`
    : title === undefined
      ? msg("Delegated task waits for you")
      : msg`Delegated task "${{ title }}" waits for you`;
const MANY = /^(\d+)(?: of (\d+))? delegated tasks (finished|failed|stopped)(?:: (.+))?$/su;

const one = (title: string, what: string) => {
  switch (what) {
    case "finished":
      return msg`Delegated task "${{ title }}" finished`;
    case "failed":
      return msg`Delegated task "${{ title }}" failed`;
    case "stopped":
      return msg`Delegated task "${{ title }}" stopped`;
    case "has a question":
      return msg`Delegated task "${{ title }}" has a question`;
    default:
      return msg`Delegated task "${{ title }}" asks for permission`;
  }
};
/** The server has no name for the task. */
const UNNAMED: Readonly<Record<string, string>> = {
  finished: msg("Delegated task finished"),
  failed: msg("Delegated task failed"),
  stopped: msg("Delegated task stopped"),
  "has a question": msg("Delegated task has a question"),
  "asks for permission": msg("Delegated task asks for permission"),
};
const many = (count: string, titles: string | undefined, what: string) => {
  switch (what) {
    case "finished":
      return titles === undefined
        ? msg`${{ count }} delegated tasks finished`
        : msg`${{ count }} delegated tasks finished: ${{ titles }}`;
    case "failed":
      return titles === undefined
        ? msg`${{ count }} delegated tasks failed`
        : msg`${{ count }} delegated tasks failed: ${{ titles }}`;
    default:
      return titles === undefined
        ? msg`${{ count }} delegated tasks stopped`
        : msg`${{ count }} delegated tasks stopped: ${{ titles }}`;
  }
};

export function fwaiTaskNoticeText(
  { source, summary }: Pick<OrchestrationV2Notification, "source" | "summary">,
  resolve: M,
): string {
  const waiting = WAITS.exec(summary);
  if (waiting !== null && (source.kind === "system" || source.kind === "delegated_task")) {
    return resolve(waits(waiting[1]!, waiting[2]));
  }
  if (source.kind !== "delegated_task") return summary;
  const single = ONE.exec(summary);
  if (single !== null) {
    const [, title, what] = single;
    return resolve(title === undefined ? UNNAMED[what!]! : one(title, what!));
  }
  const [, count, total, what, titles] = MANY.exec(summary) ?? [];
  if (count === undefined) return summary;
  return resolve(many(total === undefined ? count : `${count}/${total}`, titles, what!));
}
