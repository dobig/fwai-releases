// fwai: what every client says about fwai Bot's jobs, in the reader's language. What two clients
// say alike is said here once.
import type {
  FwaiJobRecord,
  FwaiJobSaying,
  FwaiJobsError,
  FwaiJobSummary,
  FwaiJobTimelineEntry,
} from "@t3tools/contracts";
import { type M, msg, part, plural } from "gt-i18n";

import type { FwaiJobFilter, FwaiJobGroupKey, FwaiJobTone } from "./jobList.ts";

type Copy = NonNullable<Parameters<M>[0]>;

const TONE_LABELS = {
  waiting_for_user: msg({ context: "a job's state: the user has to answer" })`Waiting for you`,
  error: msg({ context: "a job's state" })`Failed`,
  stuck: msg({ context: "a job's state: it runs, but nothing was heard from it" })`May be stuck`,
  running: msg({ context: "a job's state" })`In progress`,
  external: msg({ context: "a job's state: it waits for a merge, a check or a date" })`Waiting`,
  done: msg({ context: "a job's state" })`Done`,
  parked: msg({ context: "a job's state: put aside by the user" })`On hold`,
  dropped: msg({ context: "a job's state: the user called it off" })`Dropped`,
} as const satisfies Record<FwaiJobTone, unknown>;
const UNREAD = msg({ context: "a finished job the user has not opened yet" })`Unread`;
const WAS_IN_PROGRESS = msg({
  context: "a job's or a step's state before its computer went offline",
})`Was in progress`;

export const jobFilterLabel = (filter: FwaiJobFilter): Copy =>
  filter === "unread" ? UNREAD : TONE_LABELS[filter];

export const JOB_GROUP_LABELS = {
  today: msg({ context: "group of jobs by when they were last active" })`Today`,
  waiting: msg({ context: "group of jobs that need the user" })`Waiting for you`,
  week: msg({ context: "group of jobs by when they were last active" })`Past week`,
  older: msg({ context: "group of jobs by when they were last active" })`Older`,
} as const satisfies Record<FwaiJobGroupKey, unknown>;

/**
 * The state in words; the dot's colour is never the only sign of it. Whether a job still runs is
 * not known while its computer cannot be reached.
 */
export function jobStateText(
  job: Pick<FwaiJobSummary, "state" | "maybeStuck" | "unread">,
  resolve: M,
  offline = false,
): string {
  if (offline && job.state === "running") return resolve(WAS_IN_PROGRESS);
  if (job.state === "done" && job.unread === true) return resolve(UNREAD);
  return resolve(
    TONE_LABELS[job.state === "running" && job.maybeStuck === true ? "stuck" : job.state],
  );
}

const PERMISSIONS: Readonly<Record<string, Copy>> = {
  command: msg`Permission to run a command`,
  "file-read": msg`Permission to read files`,
  "file-change": msg`Permission to change files`,
  skill: msg`Permission to use a skill`,
};
const NOT_STARTED = msg({ context: "a step of a job" })`Not started`;
/** What fwai says itself (`jobSays.ts` on the server), by its code. */
const SAYINGS: Readonly<Record<string, Copy | ((value: string) => Copy)>> = {
  nobody: NOT_STARTED,
  owner_failed: msg({ context: "why a job stopped" })`The agent failed`,
  owner_not_started: msg({ context: "why a job stopped" })`The agent failed to start`,
  step_failed: msg({ context: "why a job stopped" })`A step failed`,
  bots_move: msg({ context: "why a job goes on" })`Waiting for fwai Bot`,
  question: msg`A question for you`,
  permission: (kind) => PERMISSIONS[kind] ?? msg`Permission request`,
  issue: "Issue",
  pull_request: "PR",
  may_merge: msg`The PR may still be merged`,
  date: msg({ context: "what a job waits for" })`A set date`,
  job: (number) => msg`Job #${{ number }}`,
  not_picked_up: msg({ context: "an issue the job waits for" })`Not picked up yet`,
  picked_up: msg({ context: "an issue the job waits for" })`Picked up, no PR yet`,
  pull_request_open: msg({ context: "an issue the job waits for" })`PR open`,
  open: msg({ context: "issue or pull request state" })`Open`,
  merged: (links) => msg`Merged: ${{ links }}`,
  no_verdict: msg`The review has no summary`,
  decided_in_list: msg`You decided this in the job list`,
  answer: msg({ context: "what a job that only asks something is for" })`Your answer`,
};
/** What the server says beside `text`, in the reader's language; the words of others stay. */
export function jobSaysText(text: string, saying: FwaiJobSaying | undefined, resolve: M): string {
  const known = saying === undefined ? undefined : SAYINGS[saying.code];
  if (known === undefined) return text;
  return resolve(typeof known === "function" ? known(saying?.value ?? "") : known);
}

/** Why it is in its state; null when that says no more than the state does. */
export function jobReasonText(
  job: Pick<FwaiJobSummary, "reason" | "reasonAs">,
  resolve: M,
): string | null {
  const { reason, reasonAs } = job;
  if (reason === null || reasonAs === undefined) return reason;
  const said = reasonAs.filter(({ code }) => code !== "nobody");
  return said.length === 0
    ? null
    : [...new Set(said.map((saying) => jobSaysText(reason, saying, resolve)))].join(" · ");
}

/** Over the steps of a job that has no owner; null where its state or its question says it all. */
export function jobWithoutOwnerText(
  job: Pick<FwaiJobSummary, "state" | "reason" | "reasonAs">,
  resolve: M,
): string | null {
  switch (job.state) {
    case "running":
      return resolve(msg({ context: "a job no other agent was given" })`fwai Bot is on it`);
    case "external":
      return jobReasonText(job, resolve) ?? resolve(TONE_LABELS.external);
    default:
      return null;
  }
}

/** `2 in progress`, for a summary under or over the list. */
export function jobCountText(tone: FwaiJobTone, count: number, resolve: M): string {
  switch (tone) {
    case "waiting_for_user":
      return resolve(msg`${{ count }} waiting for you`);
    case "error":
      return resolve(msg({ context: "number of jobs" })`${{ count }} failed`);
    case "running":
      return resolve(msg({ context: "number of jobs" })`${{ count }} in progress`);
    case "stuck":
      return resolve(msg({ context: "number of jobs" })`${{ count }} may be stuck`);
    case "external":
      return resolve(
        msg({
          context: "number of jobs that wait for a merge, a check or a date",
        })`${{ count }} waiting`,
      );
    case "done":
      return resolve(msg({ context: "number of jobs" })`${{ count }} done`);
    case "parked":
      return resolve(msg({ context: "number of jobs the user put aside" })`${{ count }} on hold`);
    case "dropped":
      return resolve(msg({ context: "number of jobs" })`${{ count }} dropped`);
  }
}

/** Why a change was not made; the server's own words only where nothing better is known. */
export function jobErrorText(reason: FwaiJobsError["reason"] | undefined, resolve: M): string {
  switch (reason) {
    case "not_found":
      return resolve(msg`This job no longer exists.`);
    case "changed":
      return resolve(msg`This job was just updated. Please check it again.`);
    case "ended":
      return resolve(msg`This job has already ended.`);
    case "answered":
      return resolve(msg`This question has already been answered.`);
    default:
      return resolve(msg`Action failed. Check your connection and try again.`);
  }
}

const STEP_LABELS = {
  planned: NOT_STARTED,
  running: msg({ context: "a step of a job" })`In progress`,
  done: msg({ context: "a step of a job" })`Done`,
  failed: msg({ context: "a step of a job" })`Failed`,
  cancelled: msg({ context: "a step of a job" })`Cancelled`,
  left_open: msg({
    context: "a step of a job: its agent ended and never said how it went",
  })`Unknown`,
} as const satisfies Record<FwaiJobTimelineEntry["status"], unknown>;

export const jobStepText = (
  step: Pick<FwaiJobTimelineEntry, "status" | "waiting">,
  resolve: M,
  offline = false,
): string =>
  resolve(
    step.waiting === true
      ? TONE_LABELS.waiting_for_user
      : offline && step.status === "running"
        ? WAS_IN_PROGRESS
        : STEP_LABELS[step.status],
  );

type Person = FwaiJobRecord["people"][number];
const ROLE_LABELS = {
  // Only those who were: the one responsible now is not listed (`jobOthers`).
  owner: msg({
    context: "who worked on a job: the agent responsible for it before another took over",
  })`Previous owner`,
  helper: msg({ context: "who works on a job: an agent the owner asked" })`Subagent`,
  review: msg({ context: "who works on a job: an agent that checks it" })`Reviewer`,
} as const satisfies Record<Person["role"], unknown>;
const PERSON_LABELS = {
  running: msg({ context: "an agent's work" })`Running`,
  ok: msg({ context: "an agent's work" })`Done`,
  failed: msg({ context: "an agent's work" })`Failed`,
  stopped: msg({ context: "an agent's work" })`Stopped`,
  lost: msg({ context: "an agent's work: nothing is known of how it ended" })`Disconnected`,
} as const satisfies Record<Person["status"], unknown>;
const WAS_RUNNING = msg({
  context: "an agent's work before its computer went offline",
})`Was running`;

/** `Subagent · Running`, of those beside the owner (`jobOthers`). */
export const jobPersonText = (
  { role, status }: Pick<Person, "role" | "status">,
  resolve: M,
  offline = false,
): string =>
  `${resolve(ROLE_LABELS[role])} · ${resolve(
    offline && status === "running" ? WAS_RUNNING : PERSON_LABELS[status],
  )}`;
/** `Subagent · Look at the coupons`. */
export const jobHelperText = (
  { role, title }: Pick<Person, "role" | "title">,
  resolve: M,
): string => `${resolve(ROLE_LABELS[role])} · ${title}`;

const NOT_NEEDED = msg({ context: "a condition of a job the user let go" })`Not needed`;
export const JOB_CONDITION_LABELS = {
  unmet: msg({ context: "a condition of a job" })`Not met`,
  met: msg({ context: "a condition of a job" })`Met`,
  waived: NOT_NEEDED,
  withdrawn: NOT_NEEDED,
} as const satisfies Record<FwaiJobRecord["conditions"][number]["status"], unknown>;
export const JOB_CONDITION_SOURCES = {
  user: msg({ context: "who set a condition: the user" })`You`,
  bot: "fwai Bot",
  default: msg({ context: "who set a condition: the project's own rules" })`Project rule`,
} as const satisfies Record<FwaiJobRecord["conditions"][number]["source"], unknown>;

const OUTPUT_LABELS = {
  pr: "PR",
  issue: "Issue",
  file: msg({ context: "what a job made" })`File`,
} as const satisfies Record<FwaiJobRecord["outputs"][number]["type"], unknown>;
const OUTPUT_STATES: Readonly<Record<string, Copy>> = {
  open: msg({ context: "issue or pull request state" })`Open`,
  merged: msg({ context: "pull request state" })`Merged`,
  closed: msg({ context: "issue or pull request state" })`Closed`,
};
/** `PR · Merged`. */
export const jobOutputText = (
  { type, state }: Pick<FwaiJobRecord["outputs"][number], "type" | "state">,
  resolve: M,
): string =>
  [
    resolve(OUTPUT_LABELS[type]),
    ...(state === undefined ? [] : [resolve(OUTPUT_STATES[state] ?? state)]),
  ].join(" · ");

/** The headings of a job shown in full. */
export const JOB_SECTIONS = {
  steps: msg({ context: "of a job" })`Steps`,
  waits: msg({ context: "what a job waits for outside" })`Waiting on`,
  conditions: msg({ context: "the conditions a job has to meet" })`Done when`,
  outputs: msg({ context: "what a job made" })`Outputs`,
  answered: msg({ context: "the questions the user has answered" })`Answered`,
} as const;

export const JOB_COPY = {
  /** Where its schedules and jobs are, on every client; what it lists are still jobs. */
  workbench: msg("Workbench"),
  jobs: msg({ context: "title of fwai Bot's list of jobs" })`Jobs`,
  schedules: msg`Scheduled tasks`,
  loadMore: msg`Load more`,
  more: msg({ context: "shows the rest of a list" })`More`,
  less: msg({ context: "shows only the first few of a list again" })`Less`,
  loadFailed: msg`Could not load more. Try again`,
  filter: msg`Filter by state`,
  filterAll: msg({ context: "no filter: every job" })`All`,
  filterClear: msg`Clear filter`,
  showDetails: msg({ context: "verb, shows a job in full" })`Show details`,
  retry: msg({ context: "verb, a job that failed" })`Retry`,
  /** Before the job's name, which leads to its conversation; the space is part of it. */
  task: msg({ context: "label before the name of the job shown" })`Task: `,
  ownerGone: msg`That conversation was deleted`,
  answerSome: msg`Waiting for your answer`,
  selectRecommended: msg`Select all recommended`,
  scheduleKept: msg("This cannot be undone."),
  quotaProject: msg`Quota project`,
} as const;
export const jobText = {
  offline: (name: string) => msg`“${{ name }}” is offline. Reconnect to make changes.`,
  offlineAnswer: (name: string) => msg`Reconnect to “${{ name }}” to answer.`,
  filterBy: (state: string) => msg`Filter by state: ${{ state }}`,
  filtered: (state: string, count: number) =>
    msg({ context: "the filter in use and the number of jobs" })`${{ state }} · ${{ count }}`,
  total: (count: number) =>
    msg`${plural({ count }, { one: part`${{ count }} job`, other: part`${{ count }} jobs` })}`,
  more: (count: number) => msg`${{ count }} more`,
  moreOnChain: (count: number) => msg`${{ count }} more in this chain`,
  moreActions: (name: string) => msg`More actions for “${{ name }}”`,
  waited: (time: string) => msg`waiting ${{ time }}`,
  dropTitle: (name: string) => msg`Drop “${{ name }}”?`,
  attempt: (number: number) => msg`Attempt ${{ number }}`,
  stepsAtOnce: (count: number) => msg`${{ count }} steps in parallel`,
  stepsDone: (count: number) => msg`${{ count }} steps done`,
  until: (time: string) => msg`until ${{ time }}`,
  answered: (count: number, total: number) => msg`${{ count }}/${{ total }} answered`,
  scheduleDelete: (name: string) => msg`Delete scheduled task “${{ name }}”?`,
};

export const JOB_SCHEDULE_LABELS = {
  running: msg({ context: "a scheduled task" })`Running`,
  queued: msg({ context: "a scheduled task" })`Queued`,
  failed: msg({ context: "a scheduled task" })`Last run failed`,
  succeeded: msg({ context: "a scheduled task" })`Last run succeeded`,
  never: msg({ context: "a scheduled task" })`Never run`,
  paused: msg({ context: "a scheduled task" })`Paused`,
} as const;
