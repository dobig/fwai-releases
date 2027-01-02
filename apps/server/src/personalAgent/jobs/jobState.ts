// fwai: what a job shows and whether it may close, worked out from its record. One function for an
// event, the periodic check and the server's start, so they cannot disagree.
import type { FwaiJobAsk, FwaiJobState, ThreadId } from "@t3tools/contracts";

import {
  isOpen,
  itemsOf,
  type JobDetail,
  jobLabel,
  ownerThread,
  runningRuns,
  voidReview,
  withJob,
} from "./jobModel.ts";
import { SAYS } from "./jobSays.ts";

/** Something only the user can answer now. */
export interface AskedOfUser {
  readonly since: number;
  readonly what: string;
  /** What a permission is for: the command, the file. */
  readonly detail?: string;
  /** Where it is asked, and whether it is a question the record holds or a permission. */
  readonly threadId: ThreadId;
  readonly question: boolean;
  /** The request's own id, and what kind of card answers it. */
  readonly id: string;
  readonly kind: FwaiJobAsk["what"]["kind"];
}

const LOST_WITHIN_MS = 60_000;
/** `checked_at` is written this often when nothing else changed. */
const CHECKED_EVERY_MS = 5 * 60_000;

/** Failures nobody is dealing with: a running owner deals with its helpers' itself. */
const openFailures = (detail: JobDetail): ReadonlyArray<string> => {
  const owner = detail.runs.findLast((run) => run.role === "owner");
  if (owner?.status === "running") return [];
  const failures: Array<string> = [];
  if (owner !== undefined && owner.body.handled !== true) {
    if (owner.status === "failed") failures.push(SAYS.ownerFailed);
    if (owner.status === "lost") failures.push(SAYS.ownerNotStarted);
  }
  for (const step of itemsOf(detail, "step")) {
    if (step.status !== "failed") continue;
    if (runningRuns(detail).some((run) => run.step === step.ref)) continue;
    const why = voidReview(detail, step.ref);
    failures.push(`step ${step.ref} failed${why === null ? "" : ` (${why})`}`);
  }
  return failures;
};

const isStalled = (detail: JobDetail) =>
  detail.job.body.stalledAt !== undefined &&
  detail.job.body.stalledAt >= detail.job.body.progressAt;

interface Shown {
  readonly state: FwaiJobState;
  readonly reason: string | null;
  readonly waitingSince: number | null;
  /** Nothing runs, waits or is asked: the next move is the Bot's. */
  readonly botsTurn: boolean;
}

const shown = (detail: JobDetail, asked: ReadonlyArray<AskedOfUser>): Shown => {
  const waiting = [
    ...asked.map(({ since, what }) => ({ since, what })),
    ...itemsOf(detail, "question").flatMap(({ status, body, startedAt }) =>
      status === "open" && body.source !== "request"
        ? [{ since: startedAt ?? detail.job.stateSince, what: body.inFull ?? body.text }]
        : [],
    ),
  ].toSorted((left, right) => left.since - right.since);
  const failures = openFailures(detail);
  const running = runningRuns(detail);
  const waits = itemsOf(detail, "wait").filter((wait) => wait.status === "waiting");
  const botsTurn =
    waiting.length === 0 && failures.length === 0 && running.length === 0 && waits.length === 0;
  const base = { waitingSince: null, botsTurn };
  if (waiting.length > 0) {
    return {
      ...base,
      state: "waiting_for_user",
      reason: waiting[0]!.what,
      waitingSince: waiting[0]!.since,
    };
  }
  if (failures.length > 0) return { ...base, state: "error", reason: failures.join("; ") };
  if (isStalled(detail) && botsTurn) {
    return { ...base, state: "error", reason: SAYS.nobody };
  }
  if (running.length > 0) return { ...base, state: "running", reason: null };
  if (waits.length > 0) return { ...base, state: "external", reason: waits[0]!.body.text };
  return { ...base, state: "running", reason: SAYS.botsMove };
};

/** The detail with its state worked out again; the same object when nothing changed. */
export const withState = (
  detail: JobDetail,
  asked: ReadonlyArray<AskedOfUser>,
  now: number,
): JobDetail => {
  const { job } = detail;
  if (!isOpen(detail)) {
    if (job.judgment === "filed" || job.state === job.judgment) return detail;
    return withJob(detail, {
      state: job.judgment as FwaiJobState,
      reason: null,
      stateSince: now,
      waitingSince: null,
      lastActiveAt: now,
      checkedAt: now,
    });
  }
  const next = shown(detail, asked);
  const turnSince = next.botsTurn ? (job.body.turnSince ?? now) : undefined;
  const changed = next.state !== job.state || next.reason !== job.reason;
  if (
    !changed &&
    next.waitingSince === job.waitingSince &&
    turnSince === job.body.turnSince &&
    now - job.checkedAt < CHECKED_EVERY_MS
  ) {
    return detail;
  }
  return withJob(
    detail,
    {
      state: next.state,
      reason: next.reason,
      waitingSince: next.waitingSince,
      stateSince: next.state === job.state ? job.stateSince : now,
      lastActiveAt: next.state === job.state ? job.lastActiveAt : now,
      checkedAt: now,
    },
    { turnSince },
  );
};

const stepNote = (detail: JobDetail, step: string) => {
  const why = voidReview(detail, step);
  return why === null ? "" : `: ${why}`;
};

/** What still keeps a job from being done, in words for the Bot; empty when nothing does. */
export const closeBlockers = (detail: JobDetail): ReadonlyArray<string> => [
  ...itemsOf(detail, "condition").flatMap((item) =>
    item.status === "unmet" ? [`condition i${item.id} is not met: ${item.body.text}`] : [],
  ),
  ...itemsOf(detail, "step").flatMap((item) =>
    item.status === "done" || item.status === "cancelled"
      ? []
      : [`step ${item.ref} is ${item.status}${stepNote(detail, item.ref)}`],
  ),
  ...runningRuns(detail).map((run) =>
    run.role === "owner" ? "its owner still runs" : `a ${run.role} still runs on ${run.step}`,
  ),
  ...itemsOf(detail, "question").flatMap((item) =>
    item.status === "open" ? [`question i${item.id} is not answered: ${item.body.text}`] : [],
  ),
  ...itemsOf(detail, "wait").flatMap((item) =>
    item.status === "waiting" ? [`it still waits for i${item.id}: ${item.body.text}`] : [],
  ),
  ...(detail.job.body.staleReview === true
    ? [
        "the code changed after its review: have it reviewed again, or say why not with op review_ok",
      ]
    : []),
];

/**
 * Why the Bot must look at a job, or null: nothing runs, waits or is asked, or something broke.
 * Of a dropped job, everything outside that ended since the Bot was last told, at `toldAt`.
 */
export const gapOf = (
  detail: JobDetail,
  toldAt: number | null = null,
): {
  readonly since: number;
  readonly text: string;
  /** Said a single time, whatever comes of it. */
  readonly once?: boolean;
} | null => {
  const { job } = detail;
  const said = (since: number, text: string) => ({
    since,
    text: `${jobLabel(job.id)} ${job.body.name}: ${text}`,
  });
  if (job.unfiled && job.judgment === "open") {
    if (detail.runs.length === 0) {
      return itemsOf(detail, "question").some(({ status }) => status === "open")
        ? {
            ...said(
              job.stateSince,
              "you asked your user this and named no job. Say with op `file` which job it belongs to, or that it is a job of its own. It is still open: do not ask it again.",
            ),
            once: true,
          }
        : null;
    }
    return said(
      job.stateSince,
      "found outside every job. Say with op `file` whether it belongs to one, is a job of its own, or none.",
    );
  }
  if (job.judgment !== "open") {
    if (job.judgment !== "dropped" || job.body.newActivityAt === undefined) return null;
    const ended = itemsOf(detail, "wait")
      .filter(
        ({ status, endedAt }) =>
          status === "arrived" && endedAt! > Math.max(job.closedAt ?? 0, toldAt ?? 0),
      )
      .toSorted((left, right) => left.endedAt! - right.endedAt!);
    const last = ended.at(-1);
    if (last === undefined) return null;
    const what = ended.map(({ body }) => `${body.url ?? body.text}: ${body.seen}`).join("; ");
    return said(
      last.endedAt!,
      `it was dropped, and what still ran outside has ended (${what}). Tell your user.`,
    );
  }
  const failures = openFailures(detail);
  if (failures.length > 0) {
    return said(
      job.stateSince,
      `${failures.join("; ")}. Have the same thread go on, give it a new owner, or cancel the step.`,
    );
  }
  const stuck = itemsOf(detail, "wait").find(
    ({ status, body }) => status === "waiting" && body.stuckAt !== undefined,
  );
  if (stuck !== undefined && job.state === "external") {
    return said(
      stuck.body.stuckAt!,
      `nothing new for long at ${stuck.body.url ?? stuck.body.text}. Look why; tell your user only if it is really stuck.`,
    );
  }
  if (job.body.turnSince === undefined) return null;
  const ended = ownerThread(detail) === null ? "nobody works on it" : "its owner ended";
  // A question goes with the turn that asked it, for instance when the server restarts.
  const lost = itemsOf(detail, "question").findLast(
    ({ status, body, endedAt }) =>
      status === "dropped" &&
      body.source === "request" &&
      (endedAt ?? 0) >= job.body.turnSince! - LOST_WITHIN_MS,
  );
  return said(
    job.body.turnSince,
    `${ended} and nothing else is under way.${lost === undefined ? "" : ` Its question went unanswered with it: ${JSON.stringify(lost.body.text)}; ask it again if it still matters.`} Check it and go on, register what it waits for, or close it.`,
  );
};
