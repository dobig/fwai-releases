// fwai: folds what the threads and pull requests say now into a job's record. An event only says
// "look again", so one that is lost, late or repeated leaves the same record behind.
import { withDeclared } from "./jobConsent.ts";
import type { OrchestrationV2RunStatus, ThreadId } from "@t3tools/contracts";

import {
  changeItem,
  clip,
  isOpen,
  itemsOf,
  type JobDetail,
  type JobJudgment,
  type ItemOf,
  type JobRun,
  newItem,
  nextAttempt,
  ownerThread,
  progressed,
  type RequestPart,
  withItem,
  withJob,
  withRun,
} from "./jobModel.ts";
import { SAYS, saysMerged, saysPullRequestOpen } from "./jobSays.ts";

export interface RunFacts {
  readonly id: string;
  readonly status: OrchestrationV2RunStatus;
  readonly startedAt: number;
  readonly endedAt: number | null;
  /** It ended with the server and goes on by itself. */
  readonly restarting: boolean;
  /** Its last reply, read once, when it is first seen ended. */
  readonly result: string | null;
  /**
   * Files it may have made, as they were named. `edited`: with its own tools. `files`: what changed
   * in its folder meanwhile, by a command of its own or by anybody else at work there.
   */
  readonly edited: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
  /** Its checkpoint holds changed files; for a review, ones it can have changed itself. */
  readonly wroteCode: boolean;
}

export interface QuestionFacts {
  readonly requestId: string;
  readonly at: number;
  readonly text: string;
  readonly options: ReadonlyArray<string>;
  readonly parts: ReadonlyArray<RequestPart>;
}

export interface PullRequestFacts {
  readonly key: string;
  readonly url: string;
  readonly title: string | null;
  readonly state: "open" | "closed" | "merged" | null;
  readonly checks: string | null;
  readonly mergedAt: number | null;
}

export interface ThreadFacts {
  readonly threadId: ThreadId;
  /** False when no such thread is stored. */
  readonly exists: boolean;
  /** The thread it is a copy of, the one that is a copy of, and so on. */
  readonly copiedFrom: ReadonlyArray<string>;
  /** Oldest first. */
  readonly runs: ReadonlyArray<RunFacts>;
  readonly questions: ReadonlyArray<QuestionFacts>;
  /** How questions the record still holds open ended, by request; null: without an answer. */
  readonly settled: ReadonlyMap<string, string | null>;
  /** Those of them that somebody other than the user answered. */
  readonly notTheirs?: ReadonlySet<string>;
  readonly pullRequests: ReadonlyArray<PullRequestFacts>;
}

export interface Facts {
  readonly threads: ReadonlyArray<ThreadFacts>;
  readonly jobs: ReadonlyMap<number, JobJudgment>;
  readonly now: number;
  /** When this server started: a delegation it did not send itself was cut off by that. */
  readonly bootAt: number;
}

/** A delegation is sent right after it is written down. */
const SENT_WITHIN_MS = 60_000;
const RESULT_MAX = 600;
const NOTE_MAX = 300;

const runStatus = (run: RunFacts): JobRun["status"] | null => {
  switch (run.status) {
    case "queued":
      return null;
    case "completed":
      return "ok";
    case "failed":
      return run.restarting ? "running" : "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return run.restarting ? "running" : "stopped";
    default:
      return "running";
  }
};

/** Only a review's own run ends its step; `foldReviews` then sees whether it may. */
const stepAfterReview = (
  detail: JobDetail,
  step: ItemOf<"step">,
  run: JobRun,
  at: number,
): JobDetail =>
  run.status === "ok"
    ? changeItem(detail, step, {
        status: "done",
        endedAt: at,
        body: { verdict: clip(run.result ?? SAYS.noVerdict, RESULT_MAX) },
      })
    : changeItem(detail, step, { status: "failed", endedAt: at });

/** A helper's end is its step's, unless the owner has already said how that went. */
const stepAfterRun = (detail: JobDetail, run: JobRun, at: number): JobDetail => {
  const step = itemsOf(detail, "step").find((item) => item.ref === run.step);
  if (step === undefined || step.status === "cancelled") return detail;
  if (step.body.review === true && run.status !== "running") {
    return run.role === "review" ? stepAfterReview(detail, step, run, at) : detail;
  }
  switch (run.status) {
    case "running":
      return changeItem(detail, step, {
        status: "running",
        startedAt: run.startedAt,
        endedAt: null,
      });
    case "ok":
      if (step.status === "done") return detail;
      return changeItem(detail, step, {
        status: "done",
        endedAt: at,
        body:
          step.body.note === undefined && run.result !== null
            ? { note: clip(run.result, NOTE_MAX), noteBy: "system" }
            : {},
      });
    default:
      return step.status === "done"
        ? detail
        : changeItem(detail, step, { status: "failed", endedAt: at });
  }
};

const foldRuns = (start: JobDetail, thread: ThreadFacts, facts: Facts): JobDetail => {
  let detail = start;
  const known = detail.runs.findLast((run) => run.threadId === thread.threadId);
  if (known === undefined) return detail;
  for (const [index, seen] of thread.runs.entries()) {
    const row = detail.runs.find((run) => run.startKey === seen.id);
    // Once the run that goes on for it runs, the one the restart cut off has ended.
    const goesOn =
      seen.restarting && thread.runs.slice(index + 1).every((run) => run.status === "queued");
    const status = runStatus({ ...seen, restarting: goesOn });
    if (status === null) continue;
    const wroteCode = seen.wroteCode || row?.wroteCode === true;
    if (row?.status === status) {
      // The checkpoint can come after the end.
      if (wroteCode && !row.wroteCode) detail = withRun(detail, { ...row, wroteCode });
      continue;
    }
    // An owner that was replaced works on, but no longer for the job.
    if (row === undefined && known.role === "owner" && ownerThread(detail) !== thread.threadId) {
      continue;
    }
    const ended = status === "running" ? null : (seen.endedAt ?? facts.now);
    const next: JobRun = {
      ...(row ?? {
        id: 0,
        role: known.role,
        step: known.step,
        attempt: nextAttempt(detail, known.role, known.step),
        threadId: thread.threadId,
        startKey: seen.id,
        body: {},
      }),
      wroteCode,
      startedAt: seen.startedAt,
      status,
      endedAt: ended,
      result: seen.result === null ? (row?.result ?? null) : clip(seen.result, RESULT_MAX),
    };
    detail = withRun(detail, next);
    detail = stepAfterRun(detail, next, ended ?? facts.now);
    detail = progressed(detail, ended ?? seen.startedAt);
    if (!isOpen(detail) && row === undefined) {
      detail = withJob(detail, {}, { newActivityAt: seen.startedAt });
    }
  }
  return detail;
};

/** Why a review is none: its thread, or one it was copied from, wrote code of the job. */
const voidBy = (detail: JobDetail, review: JobRun, facts: Facts): "wrote" | "copy" | undefined => {
  const wrote = detail.runs.filter((run) => run.wroteCode);
  // What it writes after a review that counted does not undo that one; the later run is judged itself.
  if (wrote.some((run) => run.threadId === review.threadId && run.startedAt <= review.startedAt)) {
    return "wrote";
  }
  const thread = facts.threads.find(({ threadId }) => threadId === review.threadId);
  return thread?.copiedFrom.some((source) => wrote.some((run) => run.threadId === source))
    ? "copy"
    : undefined;
};

/** Takes back reviews by whoever wrote the code. Over all runs: who wrote what can be known late. */
const foldReviews = (start: JobDetail, facts: Facts): JobDetail => {
  let detail = start;
  for (const review of start.runs) {
    if (review.role !== "review" || review.status !== "ok" || review.body.void !== undefined) {
      continue;
    }
    const reason = voidBy(detail, review, facts);
    if (reason === undefined) continue;
    detail = withRun(detail, { ...review, body: { ...review.body, void: reason } });
    detail = progressed(detail, facts.now);
    if (!isOpen(detail)) detail = withJob(detail, {}, { newActivityAt: facts.now });
    const step = itemsOf(detail, "step").find((item) => item.ref === review.step);
    const last = detail.runs.findLast((run) => run.role === "review" && run.step === review.step);
    if (step?.status !== "done" || last?.startKey !== review.startKey) continue;
    detail = changeItem(detail, step, { status: "failed", body: { verdict: undefined } });
  }
  return detail;
};

const foldMissing = (start: JobDetail, thread: ThreadFacts, facts: Facts): JobDetail => {
  let detail = start;
  for (const run of detail.runs) {
    if (run.threadId !== thread.threadId || run.status !== "running") continue;
    if (run.startedAt >= facts.bootAt && facts.now - run.startedAt < SENT_WITHIN_MS) continue;
    const lost = { ...run, status: "lost" as const, endedAt: facts.now };
    detail = progressed(stepAfterRun(withRun(detail, lost), lost, facts.now), facts.now);
  }
  return detail;
};

const foldQuestions = (start: JobDetail, thread: ThreadFacts, now: number): JobDetail => {
  let detail = start;
  for (const question of thread.questions) {
    const ref = `request:${question.requestId}`;
    if (itemsOf(detail, "question").some((item) => item.ref === ref)) continue;
    const asked = newItem(
      "question",
      ref,
      "open",
      {
        text: clip(question.text, 1_000),
        options: question.options,
        parts: question.parts,
        source: "request",
        requestId: question.requestId,
        threadId: thread.threadId,
      },
      question.at,
    );
    const { detail: rest, consent } = withDeclared(detail, asked, thread.threadId);
    detail = withItem(
      rest,
      consent === undefined ? asked : { ...asked, body: { ...asked.body, consent } },
    );
    detail = progressed(detail, question.at);
  }
  for (const item of itemsOf(detail, "question")) {
    const { requestId } = item.body;
    if (item.status !== "open" || requestId === undefined || !thread.settled.has(requestId))
      continue;
    const answer = thread.settled.get(requestId) ?? null;
    detail = progressed(
      changeItem(detail, item, {
        status: answer === null ? "dropped" : "answered",
        endedAt: now,
        body:
          answer === null
            ? {}
            : { answer, ...(thread.notTheirs?.has(requestId) ? { byOther: true as const } : {}) },
      }),
      now,
    );
  }
  return detail;
};

const foldPullRequests = (
  start: JobDetail,
  links: ReadonlyArray<PullRequestFacts>,
  threadId: ThreadId | null,
  now: number,
): JobDetail => {
  let detail = start;
  for (const link of links) {
    const ref = `pr:${link.key}`;
    const known = itemsOf(detail, "output").find((item) => item.ref === ref);
    const linkedTo = known?.body.threadId ?? threadId;
    const body = {
      type: "pr" as const,
      url: link.url,
      text: link.title ?? known?.body.text ?? link.url,
      ...(linkedTo === null ? {} : { threadId: linkedTo }),
      ...(link.state === null ? {} : { state: link.state }),
      ...(link.checks === null ? {} : { checks: link.checks }),
      ...(link.mergedAt === null ? {} : { mergedAt: link.mergedAt }),
    };
    if (known === undefined) {
      detail = progressed(withItem(detail, newItem("output", ref, "active", body, now)), now);
      continue;
    }
    if (
      known.body.state === body.state &&
      known.body.checks === body.checks &&
      known.body.threadId === body.threadId &&
      known.body.mergedAt === body.mergedAt
    ) {
      continue;
    }
    detail = changeItem(detail, known, { body });
    if (known.body.state !== body.state) detail = progressed(detail, now);
  }
  return detail;
};

/** `https://host/owner/repo/pull/12` with nothing after the number, for comparing links. */
export const linkKey = (url: string) =>
  url
    .trim()
    .toLowerCase()
    .replace(/[?#].*$/u, "")
    .replace(/^(.*\/(?:pull|issues|merge_requests)\/\d+).*$/u, "$1")
    .replace(/\/+$/u, "");

const foldWaits = (start: JobDetail, facts: Pick<Facts, "jobs" | "now">): JobDetail => {
  let detail = start;
  for (const wait of itemsOf(detail, "wait")) {
    if (wait.status !== "waiting") continue;
    const { on, until, job, url } = wait.body;
    let seen: string | undefined;
    if (on === "date" && until !== undefined && until <= facts.now) seen = "the date came";
    if (on === "job" && job !== undefined) {
      const judgment = facts.jobs.get(job);
      if (judgment !== undefined && judgment !== "open" && judgment !== "parked") {
        seen = `J${job} is ${judgment}`;
      }
    }
    if (on === "pr" && url !== undefined) {
      const state = itemsOf(detail, "output").find(
        ({ body }) => body.type === "pr" && linkKey(body.url) === linkKey(url),
      )?.body.state;
      if (state === "merged" || state === "closed") seen = `it was ${state}`;
    }
    if (seen === undefined) continue;
    detail = progressed(
      changeItem(detail, wait, { status: "arrived", endedAt: facts.now, body: { seen } }),
      facts.now,
    );
  }
  return detail;
};

/** Ticks what the pull requests prove: every one not closed is merged, none with failing checks. */
const foldConditions = (start: JobDetail, now: number): JobDetail => {
  let detail = start;
  const pullRequests = itemsOf(detail, "output").filter(
    ({ status, body }) => status === "active" && body.type === "pr" && body.state !== "closed",
  );
  const proven = (since: number) =>
    pullRequests.length > 0 &&
    pullRequests.every(({ body }) => body.state === "merged" && body.checks !== "failing") &&
    pullRequests.some(({ body }) => (body.mergedAt ?? now) >= since);
  for (const item of itemsOf(detail, "condition")) {
    if (item.status !== "unmet" || item.body.proof !== "system" || !proven(item.body.since))
      continue;
    const text = saysMerged(pullRequests.map(({ body }) => body.url));
    detail = progressed(
      changeItem(detail, item, {
        status: "met",
        endedAt: now,
        body: { evidence: [...item.body.evidence, { text, by: "system", at: now }] },
      }),
      now,
    );
  }
  return detail;
};

/** The job as its threads, their pull requests and the clock have it now, before its state. */
export const foldFacts = (start: JobDetail, facts: Facts): JobDetail => {
  let detail = start;
  for (const thread of facts.threads) {
    detail = thread.exists ? foldRuns(detail, thread, facts) : foldMissing(detail, thread, facts);
    detail = foldQuestions(detail, thread, facts.now);
    detail = foldPullRequests(detail, thread.pullRequests, thread.threadId, facts.now);
  }
  detail = foldReviews(detail, facts);
  return foldConditions(foldWaits(detail, facts), facts.now);
};

/** What was read of a link outside this computer. */
export type OutsideFacts =
  | { readonly type: "pr"; readonly url: string; readonly pullRequest: PullRequestFacts }
  | {
      readonly type: "issue";
      readonly url: string;
      readonly open: boolean;
      readonly labels: ReadonlyArray<string>;
      readonly pullRequests: ReadonlyArray<PullRequestFacts>;
    };

const issueWords = (
  facts: Extract<OutsideFacts, { readonly type: "issue" }>,
  labels: ItemOf<"wait">["body"]["labels"],
): { readonly seen: string; readonly over: boolean } => {
  const has = (label: string | undefined) => label !== undefined && facts.labels.includes(label);
  const merged = facts.pullRequests.filter(({ state }) => state === "merged");
  const open = facts.pullRequests.filter(({ state }) => state === "open");
  if (has(labels?.human)) return { seen: `it needs a person (${labels!.human})`, over: true };
  if (merged.length > 0 && open.length === 0) {
    return { seen: saysMerged(merged.map(({ url }) => url)), over: true };
  }
  if (!facts.open) return { seen: "closed", over: true };
  if (open.length > 0) {
    return { seen: saysPullRequestOpen(open.map(({ url }) => url)), over: false };
  }
  if (has(labels?.taken)) return { seen: SAYS.pickedUp, over: false };
  if (has(labels?.trigger)) return { seen: SAYS.notPickedUp, over: false };
  return { seen: SAYS.open, over: false };
};

const HOUR_MS = 60 * 60_000;

/**
 * Folds in what issues and pull requests no thread is linked to say. An issue's pull requests are
 * the job's output. Nothing new for longer than the wait allows is said once, for the Bot to look.
 */
export const foldOutside = (
  start: JobDetail,
  outside: ReadonlyArray<OutsideFacts>,
  now: number,
): JobDetail => {
  let detail = start;
  for (const facts of outside) {
    const links = facts.type === "pr" ? [facts.pullRequest] : facts.pullRequests;
    detail = foldPullRequests(detail, links, null, now);
    if (facts.type === "pr") continue;
    for (const wait of itemsOf(detail, "wait")) {
      const { url, labels, seen, seenAt, stuckAfterHours, stuckAt } = wait.body;
      const pending = wait.status === "waiting" || wait.status === "still_running";
      if (!pending || url === undefined || linkKey(url) !== linkKey(facts.url)) continue;
      const words = issueWords(facts, labels);
      if (words.over || words.seen !== seen) {
        detail = changeItem(detail, wait, {
          ...(words.over ? { status: "arrived" as const, endedAt: now } : {}),
          body: { seen: words.seen, seenAt: now, stuckAt: undefined },
        });
        detail = progressed(detail, now);
        if (words.over && !isOpen(detail)) detail = withJob(detail, {}, { newActivityAt: now });
        continue;
      }
      const since = seenAt ?? wait.startedAt ?? now;
      if (
        stuckAfterHours !== undefined &&
        stuckAt === undefined &&
        now - since >= stuckAfterHours * HOUR_MS
      ) {
        detail = changeItem(detail, wait, { body: { stuckAt: now } });
      }
    }
  }
  for (const wait of itemsOf(detail, "wait")) {
    // A dropped job's pull request that merged or closed after all.
    if (wait.status !== "still_running" || wait.body.on !== "pr") continue;
    const state = itemsOf(detail, "output").find(
      ({ body }) => linkKey(body.url) === linkKey(wait.body.url ?? ""),
    )?.body.state;
    if (state !== "merged" && state !== "closed") continue;
    detail = changeItem(detail, wait, {
      status: "arrived",
      endedAt: now,
      body: { seen: `it was ${state}`, seenAt: now },
    });
    detail = withJob(progressed(detail, now), {}, { newActivityAt: now });
  }
  return isOpen(detail) ? foldConditions(foldWaits(detail, { jobs: new Map(), now }), now) : detail;
};
