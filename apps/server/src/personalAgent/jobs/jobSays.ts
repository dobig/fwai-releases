// fwai: what fwai itself says in a job's record, in English for the Bot and for clients that know no
// better, and the code each client puts in its reader's language instead (`jobSaysText`).
import type { FwaiJobSaying } from "@t3tools/contracts";

export const SAYS = {
  nobody: "nobody has taken it on",
  ownerFailed: "its owner failed",
  ownerNotStarted: "its owner was never started",
  botsMove: "fwai Bot has the next move",
  question: "a question",
  anIssue: "the issue",
  aPullRequest: "the pull request",
  mayMerge: "a pull request that may still merge",
  notPickedUp: "not taken up yet",
  pickedUp: "taken up, no pull request yet",
  open: "open",
  noVerdict: "No verdict was written.",
  decidedInList: "Decided by the user in the job list.",
  answer: "Your user's answer",
} as const;

const CODES = {
  [SAYS.nobody]: "nobody",
  [SAYS.ownerFailed]: "owner_failed",
  [SAYS.ownerNotStarted]: "owner_not_started",
  [SAYS.botsMove]: "bots_move",
  [SAYS.question]: "question",
  [SAYS.anIssue]: "issue",
  [SAYS.aPullRequest]: "pull_request",
  [SAYS.mayMerge]: "may_merge",
  [SAYS.notPickedUp]: "not_picked_up",
  [SAYS.pickedUp]: "picked_up",
  [SAYS.open]: "open",
  [SAYS.noVerdict]: "no_verdict",
  [SAYS.decidedInList]: "decided_in_list",
  [SAYS.answer]: "answer",
} as const satisfies Record<(typeof SAYS)[keyof typeof SAYS], FwaiJobSaying["code"]>;

/** Those that name something: what fwai writes, and what of it a client needs. */
export const saysPermission = (kind: string) => `permission (${kind})`;
export const saysMerged = (urls: ReadonlyArray<string>) => `merged: ${urls.join(", ")}`;
export const saysPullRequestOpen = (urls: ReadonlyArray<string>) =>
  `pull request open: ${urls.join(", ")}`;
export const saysUntil = (until: string) => `until ${until}`;
export const saysJob = (job: string) => `job ${job}`;
const NAMING: ReadonlyArray<readonly [RegExp, FwaiJobSaying["code"]]> = [
  [/^permission \((.+)\)$/u, "permission"],
  [/^merged: (.+)$/u, "merged"],
  [/^pull request open: (.+)$/u, "pull_request_open"],
  [/^until (\d{4}-\S+)$/u, "date"],
  [/^job J(\d+)$/u, "job"],
  // A step's name may hold spaces, but not the end of one failure and the start of another.
  [/^step ((?:(?! failed; ).)+?) failed(?: \(.*\))?$/u, "step_failed"],
];

/** The code of something fwai wrote; undefined for the words of the user, the Bot and its agents. */
export const sayingOf = (text: string | null | undefined): FwaiJobSaying | undefined => {
  if (text == null) return undefined;
  const code = (CODES as Readonly<Record<string, FwaiJobSaying["code"]>>)[text];
  if (code !== undefined) return { code };
  for (const [pattern, named] of NAMING) {
    const value = pattern.exec(text)?.[1];
    if (value !== undefined) return { code: named, value };
  }
  return undefined;
};
/** `as` beside a text field, where fwai wrote it. */
export const saidBy = <Name extends string>(name: Name, text: string | null | undefined) => {
  const saying = sayingOf(text);
  return (saying === undefined ? {} : { [name]: saying }) as {
    readonly [K in Name]?: FwaiJobSaying;
  };
};

/** Under what the Bot is told of ended work: its details are for the record. */
export const SAY_PLAINLY =
  "Tell your user clearly and in short what came of it and what is left for them; how it went on inside, and who or what held it up there, stays here.";
