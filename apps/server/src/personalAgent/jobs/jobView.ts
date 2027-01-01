// fwai: a job as the user's clients show it (`fwai.jobs.*`), worked out from its record and what is
// known of its threads. Pure: `JobFeed` reads both.
import type {
  FwaiJobId,
  FwaiJobItemId,
  FwaiJobQuestion,
  FwaiJobRecord,
  FwaiJobSummary,
  FwaiJobTimelineEntry,
  FwaiJobWindowQuestion,
  OrchestrationV2ThreadShell,
  OrchestrationV2UserInputQuestion,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { MessageId } from "@t3tools/contracts";
import { withJobNames } from "@t3tools/shared/fwaiJobCards";

import {
  cardsOf,
  clip,
  isOpen,
  type ItemOf,
  itemsOf,
  type JobDetail,
  jobLabel,
  type JobRun,
  outputsOf,
  ownerThread,
  questionsOf,
  runningRuns,
} from "./jobModel.ts";
import { hasPullRequest } from "./jobOperations.ts";
import { saidBy, sayingOf } from "./jobSays.ts";
import type { AskedOfUser } from "./jobState.ts";
import { plainWords } from "./jobWords.ts";

const PROGRESS_MAX = 200;
/** A window's older questions are read from the messages after them. */
const WINDOW_QUESTIONS_MAX = 20;

/** What is known of a job's threads; a deleted one is absent. */
export interface JobSurroundings {
  readonly shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly projects: ReadonlyMap<ProjectId, string>;
}

const label = (id: number) => jobLabel(id) as FwaiJobId;
const itemId = (item: { readonly id: number }) => `i${item.id}` as FwaiJobItemId;
const ended = (at: number | null) => at ?? 0;

const isAtWork = (detail: JobDetail) => isOpen(detail) && runningRuns(detail).length > 0;

/** One line on where it is: what runs, else what it waits for, else what came of it last. */
const progressOf = (detail: JobDetail): string | undefined => {
  const steps = itemsOf(detail, "step");
  const running = steps.filter((step) => step.status === "running").at(-1);
  if (isAtWork(detail) && running !== undefined) return running.body.text;
  const { outcome } = detail.job.body;
  if (outcome !== undefined) return outcome;
  const wait = itemsOf(detail, "wait").find(({ status }) => status === "waiting");
  // What fwai calls it for want of a name is no news: it is the reason already.
  if (wait !== undefined && sayingOf(wait.body.text) === undefined) return wait.body.text;
  const last = steps
    .filter((step) => step.endedAt !== null && step.body.note !== undefined)
    .toSorted((left, right) => ended(left.endedAt) - ended(right.endedAt))
    .at(-1);
  return last?.body.note ?? detail.runs.findLast((run) => run.result !== null)?.result ?? undefined;
};

/** How the user reads what an agent wrote about one of `jobs`. */
const readBy = (jobs: ReadonlyArray<JobDetail>) => {
  const names = new Map(jobs.map(({ job }) => [job.id, job.body.name]));
  return (text: string) => plainWords(withJobNames(text, names));
};

/**
 * The window's cards that ask the job's questions, all that are open and the last of the others. A
 * job that has ended asks nothing any more, whatever became of its questions.
 */
export const windowQuestions = (detail: JobDetail): ReadonlyArray<FwaiJobWindowQuestion> => {
  const { judgment } = detail.job;
  const over = judgment !== "open" && judgment !== "parked";
  // Also one the Bot closed as the same as another: a card missing here would still take answers.
  const all = itemsOf(detail, "question").flatMap((item) =>
    cardsOf(item).map(({ messageId, optionsId, part }) => {
      const given = part === undefined ? undefined : item.body.given?.[part];
      const answer = item.body.answer ?? given;
      const status =
        item.status !== "open"
          ? item.status
          : given !== undefined
            ? ("answered" as const)
            : over
              ? ("dropped" as const)
              : ("open" as const);
      return {
        messageId: MessageId.make(messageId),
        question: optionsId,
        status,
        ...(status !== "answered" || answer === undefined ? {} : { answer }),
      };
    }),
  );
  const closed = all.filter(({ status }) => status !== "open").slice(-WINDOW_QUESTIONS_MAX);
  return all.filter((one) => one.status === "open" || closed.includes(one));
};

const flag = <Name extends string>(name: Name, on: boolean) =>
  (on ? { [name]: true } : {}) as { readonly [K in Name]?: true };

/** Several failures are one reason; all of them are fwai's or it stays in words. */
const reasonAs = (reason: string | null): Pick<FwaiJobSummary, "reasonAs"> => {
  // A reason may hold a semicolon of its own.
  const sayings = (reason?.split(/; (?=its owner |step [^;]+? failed)/u) ?? []).map(sayingOf);
  const known = sayings.filter((saying) => saying !== undefined);
  return known.length > 0 && known.length === sayings.length ? { reasonAs: known } : {};
};

export const jobSummary = (detail: JobDetail, around: JobSurroundings): FwaiJobSummary => {
  const { job } = detail;
  const progress = progressOf(detail);
  const threadId = ownerThread(detail);
  const shell = threadId === null ? undefined : around.shells.get(threadId);
  const projectName = shell === undefined ? undefined : around.projects.get(shell.projectId);
  const asked = windowQuestions(detail);
  const reads = readBy([detail]);
  return {
    id: label(job.id),
    version: job.version,
    name: job.body.name,
    chain: job.chainId === null ? null : label(job.chainId),
    state: job.state,
    reason: job.reason === null ? null : reads(job.reason),
    ...reasonAs(job.reason),
    stateSince: job.stateSince,
    checkedAt: job.checkedAt,
    lastActiveAt: job.lastActiveAt,
    waitingSince: job.waitingSince,
    openQuestions: questionsOf(detail).filter(({ status }) => status === "open").length,
    runningCount: runningRuns(detail).length,
    ...(progress === undefined ? {} : { progress: clip(reads(progress), PROGRESS_MAX) }),
    unmetConditions: itemsOf(detail, "condition").filter(({ status }) => status === "unmet").length,
    ...flag(
      "unread",
      job.judgment === "done" && (job.seenAt === null || job.seenAt < (job.closedAt ?? 0)),
    ),
    ...flag(
      "maybeStuck",
      job.body.quietSince !== undefined && isOpen(detail) && runningRuns(detail).length > 0,
    ),
    ...flag("newActivityAfterDone", !isOpen(detail) && job.body.newActivityAt !== undefined),
    ...flag("unfiled", job.unfiled),
    owner:
      threadId === null
        ? null
        : {
            threadId,
            ...(shell === undefined
              ? {}
              : { providerInstanceId: shell.providerInstanceId, projectId: shell.projectId }),
            ...(projectName === undefined ? {} : { projectName }),
          },
    ...(asked.length === 0 ? {} : { windowQuestions: asked }),
  };
};

/** The one part of a question that has no parts of its own. */
export const ONLY_PART = "answer";

const questionView = (
  detail: JobDetail,
  item: ItemOf<"question">,
  /** Of a subagent's open request; empty for any other. */
  asks: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  reads: (text: string) => string,
): FwaiJobQuestion => {
  const { body } = item;
  // What a card in the window was given is answered already.
  const parts = asks.filter(({ id }) => body.given?.[id] === undefined);
  const step =
    body.step === undefined
      ? undefined
      : (itemsOf(detail, "step").find(({ ref }) => ref === body.step)?.body.text ?? body.step);
  return {
    item: itemId(item),
    status: item.status,
    askedAt: item.startedAt ?? detail.job.stateSince,
    ...(body.answer === undefined ? {} : { answer: body.answer }),
    ...(step === undefined ? {} : { step: reads(step) }),
    ...(body.threadId === undefined ? {} : { threadId: body.threadId as ThreadId }),
    parts:
      parts.length === 0
        ? [
            {
              id: ONLY_PART,
              text: reads(body.inFull ?? body.text),
              ...saidBy("textAs", body.text),
              multiple: body.multiple === true,
              options: body.options.map((option) => ({
                label: option,
                ...(body.descriptions?.[option] === undefined
                  ? {}
                  : { description: body.descriptions[option] }),
                ...flag("recommended", body.recommended?.includes(option) === true),
              })),
            },
          ]
        : parts.map((part) => ({
            id: part.id,
            text: reads(part.question),
            multiple: part.multiSelect === true,
            options: part.options.map((option) => ({
              label: option.label,
              ...(option.description === option.label ? {} : { description: option.description }),
            })),
          })),
  };
};

const RUN_AS_STEP = {
  running: "running",
  ok: "done",
  failed: "failed",
  stopped: "cancelled",
  lost: "failed",
} as const satisfies Record<JobRun["status"], FwaiJobTimelineEntry["status"]>;

const timelineOf = (
  detail: JobDetail,
  titleOf: (threadId: ThreadId) => string,
  reads: (text: string) => string,
): FwaiJobRecord["timeline"] => {
  const { job } = detail;
  const moment = (
    id: string,
    kind: FwaiJobTimelineEntry["kind"],
    text: string,
    at: number,
  ): FwaiJobTimelineEntry => ({
    id,
    kind,
    text,
    status: "done",
    startedAt: at,
    endedAt: at,
    attempt: 1,
  });
  const openQuestions = questionsOf(detail).filter(({ status }) => status === "open");
  const steps = itemsOf(detail, "step").map((step): FwaiJobTimelineEntry => {
    const run = detail.runs.findLast((one) => one.step === step.ref && one.role !== "owner");
    const note = step.body.verdict ?? step.body.note;
    const leftOpen = step.status === "running" && !isAtWork(detail);
    return {
      id: `step:${step.ref}`,
      kind: "step",
      text: reads(step.body.text),
      ...(note === undefined ? {} : { note: reads(note) }),
      ...saidBy("noteAs", note),
      status: leftOpen ? "left_open" : step.status,
      startedAt: step.startedAt,
      endedAt: leftOpen ? (detail.runs.at(-1)?.endedAt ?? null) : step.endedAt,
      attempt: step.body.attempt,
      ...(run === undefined
        ? {}
        : { by: { role: run.role, threadId: run.threadId, title: titleOf(run.threadId) } }),
      ...(step.parent === null ? {} : { parentId: `step:${step.parent}` }),
      ...flag(
        "waiting",
        openQuestions.some(
          ({ body }) =>
            body.step === step.ref ||
            (body.threadId !== undefined && body.threadId === run?.threadId),
        ),
      ),
    };
  });
  const runs = detail.runs.flatMap((run): ReadonlyArray<FwaiJobTimelineEntry> =>
    run.role === "owner"
      ? [
          {
            id: `run:${run.startKey}`,
            kind: "run",
            text: titleOf(run.threadId),
            ...(run.result === null ? {} : { note: reads(run.result) }),
            status: RUN_AS_STEP[run.status],
            startedAt: run.startedAt,
            endedAt: run.endedAt,
            attempt: run.attempt,
          },
        ]
      : [],
  );
  const questions = questionsOf(detail).map((item): FwaiJobTimelineEntry => ({
    id: `question:${item.id}`,
    kind: "question",
    text: reads(item.body.inFull ?? item.body.text),
    ...saidBy("textAs", item.body.text),
    ...(item.body.answer === undefined ? {} : { note: item.body.answer }),
    status: item.status === "open" ? "running" : item.status === "answered" ? "done" : "cancelled",
    startedAt: item.startedAt,
    endedAt: item.endedAt,
    attempt: 1,
    ...flag("waiting", item.status === "open"),
  }));
  const pullRequests = itemsOf(detail, "output").flatMap((item) =>
    item.status === "active" && item.body.type === "pr"
      ? [
          moment(
            `output:${item.id}`,
            "pull_request",
            item.body.text,
            item.startedAt ?? job.stateSince,
          ),
        ]
      : [],
  );
  const began = Math.min(
    ...[...detail.runs.map((run) => run.startedAt), ...detail.items.map((one) => one.startedAt)]
      .filter((at) => at !== null)
      .concat(job.stateSince),
  );
  return [
    moment("opened", "opened", job.body.name, began),
    ...steps,
    ...runs,
    ...questions,
    ...pullRequests,
    ...(job.closedAt === null || isOpen(detail)
      ? []
      : [moment("closed", "closed", reads(job.body.outcome ?? ""), job.closedAt)]),
  ]
    .map((entry, index) => ({ entry, index }))
    .toSorted(
      // What has not begun comes last, in the order it was planned.
      (left, right) =>
        (left.entry.startedAt ?? Infinity) - (right.entry.startedAt ?? Infinity) ||
        left.index - right.index,
    )
    .map(({ entry }) => entry);
};

export const jobRecordView = (input: {
  readonly detail: JobDetail;
  readonly chain: ReadonlyArray<JobDetail>;
  /** Other jobs it waits for or is related to, which its agents may name by number. */
  readonly others?: ReadonlyArray<JobDetail>;
  readonly around: JobSurroundings;
  /** The questions of the subagents' open requests, by request. */
  readonly parts: ReadonlyMap<string, ReadonlyArray<OrchestrationV2UserInputQuestion>>;
  readonly approvals: ReadonlyArray<AskedOfUser & { readonly threadId: ThreadId }>;
}): FwaiJobRecord => {
  const { detail, around } = input;
  const { body } = detail.job;
  const titleOf = (threadId: ThreadId) => around.shells.get(threadId)?.title ?? body.name;
  const threads = new Map<ThreadId, JobRun>();
  for (const run of detail.runs) threads.set(run.threadId, run);
  const owner = ownerThread(detail);
  const reads = readBy([detail, ...input.chain, ...(input.others ?? [])]);
  return {
    job: jobSummary(detail, around),
    result: body.result,
    ...saidBy("resultAs", body.result),
    ...(body.outcome === undefined ? {} : { outcome: reads(body.outcome) }),
    chain: input.chain.map((one) => jobSummary(one, around)),
    questions: questionsOf(detail)
      .toSorted((left, right) => Number(right.status === "open") - Number(left.status === "open"))
      .map((item) =>
        questionView(
          detail,
          item,
          item.body.requestId === undefined ? [] : (input.parts.get(item.body.requestId) ?? []),
          reads,
        ),
      ),
    approvals: input.approvals.map(({ id, threadId, what, detail, since }) => ({
      threadId,
      what,
      ...saidBy("whatAs", what),
      ...(detail === undefined ? {} : { detail }),
      since,
      ask: id,
    })),
    conditions: itemsOf(detail, "condition").map((item) => {
      const evidence = item.body.evidence.at(-1)?.text;
      return {
        item: itemId(item),
        text: reads(item.body.text),
        status: item.status,
        source: item.body.source,
        ...(evidence === undefined ? {} : { evidence: reads(evidence) }),
        ...saidBy("evidenceAs", evidence),
        ...flag("automatic", item.body.proof === "system" && hasPullRequest(detail)),
      };
    }),
    notes: itemsOf(detail, "note").flatMap((item) =>
      item.body.heard === true
        ? []
        : [
            {
              item: itemId(item),
              text: item.body.by === "user" ? item.body.text : reads(item.body.text),
              byUser: item.body.by === "user",
              at: item.body.at,
              status: item.status,
            },
          ],
    ),
    waits: itemsOf(detail, "wait").flatMap((item) =>
      item.status === "waiting" || item.status === "still_running"
        ? [
            {
              item: itemId(item),
              text: reads(item.body.text),
              ...saidBy("textAs", item.body.text),
              ...(item.body.url === undefined ? {} : { url: item.body.url }),
              ...(item.body.until === undefined ? {} : { until: item.body.until }),
              ...(item.body.seen === undefined ? {} : { seen: reads(item.body.seen) }),
              ...saidBy("seenAs", item.body.seen),
              ...flag("stillRunning", item.status === "still_running"),
            },
          ]
        : [],
    ),
    outputs: outputsOf(detail).map((item) => ({
      item: itemId(item),
      type: item.body.type,
      url: item.body.url,
      text: item.body.text,
      ...(item.body.state === undefined ? {} : { state: item.body.state }),
    })),
    timeline: timelineOf(detail, titleOf, reads),
    people: [...threads]
      .toSorted(([left], [right]) => Number(right === owner) - Number(left === owner))
      .map(([threadId, run]) => ({
        threadId,
        role: run.role,
        title: titleOf(threadId),
        status: run.status,
        ...flag("deleted", !around.shells.has(threadId)),
      })),
    ...flag("staleReview", body.staleReview === true),
    ...(body.reviewOk === undefined ? {} : { reviewOkReason: body.reviewOk.text }),
  };
};
