// fwai: what the user changes on a job from their own clients (`fwai.jobs.apply`). It is their word,
// so it needs no quote; everything else follows the rules the Bot's own tool follows.
import {
  FWAI_JOB_ANSWER_ID,
  FWAI_JOB_NOTE_IDS,
  type FwaiJobAction,
  type FwaiJobAnswer,
  type FwaiJobOperation,
  FwaiJobRefusal,
  FwaiJobsError,
} from "@t3tools/contracts";
import { formatInlineOptionsAnswer } from "@t3tools/shared/fwaiInlineOptionsMessage";
import * as Schema from "effect/Schema";

import {
  changeItem,
  isOpen,
  type ItemOf,
  itemsOf,
  type JobDetail,
  jobLabel,
  progressed,
  runningRuns,
  withItem,
  withJob,
} from "./jobModel.ts";
import {
  applyOperations,
  newCondition,
  newNote,
  type OperationInput,
  type OperationOutcome,
  reportSteps,
} from "./jobOperations.ts";
import { TAKEN_UP_AGAIN } from "./jobText.ts";
import { asOptions } from "./jobAnswers.ts";
import { NOTHING_AROUND } from "./jobUserWords.ts";
import { answered, type RequestAnswer } from "./jobQuestions.ts";
import { SAYS } from "./jobSays.ts";
import { ONLY_PART } from "./jobView.ts";

/** Messages fwai writes for the user after they answered or asked something in the list. */
export const JOB_ANSWER_ID_PREFIX = FWAI_JOB_ANSWER_ID;

/** Kept as what shows a condition waived or a job dropped, where the Bot would quote the user. */
const IN_THE_LIST = SAYS.decidedInList;

const PRESSED_TWICE_MS = 30_000;

const isRefusal = Schema.is(FwaiJobRefusal);
export const isJobsError = Schema.is(FwaiJobsError);
const error = (reason: FwaiJobsError["reason"], message: string) =>
  new FwaiJobsError({ reason, message });

export interface UserActionOutcome extends Pick<
  OperationOutcome,
  "jobs" | "effects" | "separated"
> {
  readonly requests: ReadonlyArray<RequestAnswer>;
  /** What the owner, or else the Bot, is told the user asked for. */
  readonly said?: { readonly messageId: string; readonly text: string };
  /** What the Bot must do now, in words for it. */
  readonly ask?: string;
  /** What it is told when a job that goes on needs it after all. */
  readonly askIfNeeded?: string;
  /** The threads that stop: everything that runs, or one step's. */
  readonly stopStep?: string;
}

const questionNamed = (detail: JobDetail, id: string) => {
  const item = itemsOf(detail, "question").find((question) => `i${question.id}` === id);
  if (item === undefined) return error("not_found", `There is no question ${id}.`);
  return item.status === "open"
    ? item
    : error("answered", `${id} is ${item.status === "answered" ? "answered" : "settled"} already.`);
};

const inWords = (parts: FwaiJobAnswer["parts"]) =>
  parts
    .map((part) => part.other ?? part.picks.join(", "))
    .filter(Boolean)
    .join("; ");

/** The user's answers as the message the cards of the window send, so they read it back too. */
export const answerText = (items: ReadonlyArray<ItemOf<"question">>): string =>
  formatInlineOptionsAnswer(items.map(asOptions), {
    selections: {},
    custom: Object.fromEntries(items.map((item) => [`i${item.id}`, item.body.answer ?? ""])),
  });

const answer = (
  start: JobDetail,
  answers: ReadonlyArray<FwaiJobAnswer>,
  tell: string,
  now: number,
):
  | FwaiJobsError
  | { readonly detail: JobDetail; readonly requests: ReadonlyArray<RequestAnswer> } => {
  let detail = start;
  const requests: Array<RequestAnswer> = [];
  for (const { item: id, parts } of answers) {
    const item = questionNamed(start, id);
    if (isJobsError(item)) return item;
    const words = inWords(parts);
    if (words === "") return error("refused", `${id} got no answer.`);
    const { requestId, threadId } = item.body;
    if (item.body.source === "request" && requestId !== undefined && threadId !== undefined) {
      // The answer would set the thread that asked to work again.
      if (!isOpen(start)) return error("ended", `Take ${jobLabel(start.job.id)} up again first.`);
      // The record follows once the request says it was answered.
      requests.push({
        threadId,
        requestId,
        // With the parts a card in the window has been given.
        answers: {
          ...item.body.given,
          ...Object.fromEntries(
            parts.map((part) => [
              part.id,
              part.other ?? (part.picks.length === 1 ? part.picks[0]! : part.picks),
            ]),
          ),
        },
      });
      continue;
    }
    if (parts.some((part) => part.id !== ONLY_PART)) {
      return error("changed", `${id} asks something else now.`);
    }
    detail = answered(detail, item, words, now, true);
    // A parked job keeps the answer and stays where it is.
    if (isOpen(start)) {
      const closed = itemsOf(detail, "question").find(({ id: known }) => known === item.id)!;
      detail = changeItem(detail, closed, { body: { tell } });
    }
  }
  return { detail, requests };
};

/**
 * One action worked out over the job's record and its chain's. Every other effect is named in the
 * outcome, for `JobService` to carry out once this is stored.
 */
export const applyUserAction = (
  action: FwaiJobAction,
  start: JobDetail,
  input: Pick<OperationInput, "jobs" | "now"> & { readonly operationId: string },
): UserActionOutcome | FwaiJobsError => {
  const { now, operationId } = input;
  const label = jobLabel(start.job.id);
  const done = (detail: JobDetail, more: Partial<UserActionOutcome> = {}): UserActionOutcome => ({
    jobs: new Map(input.jobs).set(start.job.id, detail),
    effects: [],
    separated: [],
    requests: [],
    ...more,
  });
  /** By the Bot's own operations, with the user's click for a quote. */
  const by = (
    ops: ReadonlyArray<Omit<FwaiJobOperation, "job" | "quote">>,
    more: Partial<UserActionOutcome> = {},
  ): UserActionOutcome | FwaiJobsError => {
    const outcome = applyOperations(
      ops.map((op) => ({ ...op, job: label, quote: IN_THE_LIST })),
      {
        jobs: input.jobs,
        said: [
          {
            id: operationId,
            threadId: "",
            text: IN_THE_LIST,
            own: IN_THE_LIST,
            now: true,
            at: now,
            answers: [],
            decides: start.job.id,
          },
        ],
        runId: operationId,
        now,
        separations: [],
        trees: new Map(),
        // What they say of their own work needs no other proof.
        merges: new Map(),
        around: NOTHING_AROUND,
      },
    );
    return isRefusal(outcome)
      ? error("refused", outcome.message)
      : { ...outcome, requests: [], ...more };
  };
  const setField = (field: "name" | "result", value: string, was: string) =>
    start.job.body[field] === was
      ? done(
          withJob(
            start,
            {},
            {
              [field]: value,
              setByUser: [...new Set([...(start.job.body.setByUser ?? []), field])],
            },
          ),
        )
      : error("changed", `The ${field} of ${label} was changed meanwhile.`);
  const ended = error("ended", `${label} is ${start.job.judgment}.`);

  switch (action.type) {
    case "rename":
      return setField("name", action.name, action.was);
    case "set_result":
      return setField("result", action.result, action.was);
    case "add_condition":
      return isOpen(start)
        ? done(progressed(withItem(start, newCondition(action.text, "user", now)), now))
        : ended;
    case "set_condition":
      return isOpen(start) ? by([{ op: "condition", item: action.item, as: action.as }]) : ended;
    case "answer": {
      if (!isOpen(start) && start.job.judgment !== "parked") return ended;
      const result = answer(start, action.answers, `${JOB_ANSWER_ID_PREFIX}${operationId}`, now);
      return isJobsError(result) ? result : done(result.detail, { requests: result.requests });
    }
    case "dismiss_question": {
      const item = questionNamed(start, action.item);
      if (isJobsError(item)) return item;
      const { requestId, threadId } = item.body;
      return item.body.source === "request" && requestId !== undefined && threadId !== undefined
        ? done(start, { requests: [{ threadId, requestId, answers: null }] })
        : done(progressed(changeItem(start, item, { status: "dropped", endedAt: now }), now));
    }
    case "say": {
      if (!isOpen(start)) return ended;
      const said = { messageId: `${FWAI_JOB_NOTE_IDS.said}${operationId}`, text: action.text };
      const message = { id: said.messageId, threadId: "", text: action.text };
      return done(progressed(withItem(start, newNote(message, action.text, now, true)), now), {
        said,
      });
    }
    case "close":
      // One put aside can still be called off.
      return isOpen(start) || (start.job.judgment === "parked" && action.as === "dropped")
        ? by([{ op: "close", as: action.as }])
        : ended;
    case "stop":
      return isOpen(start)
        ? by([{ op: "close", as: "parked" }], {
            effects: [{ type: "stop", jobId: start.job.id, dropped: false }],
          })
        : ended;
    case "go_on": {
      const { goneOnAt } = start.job.body;
      // Pressed twice, or from a list that had not caught up: it goes on already.
      if (isOpen(start) && goneOnAt !== undefined && now - goneOnAt < PRESSED_TWICE_MS) {
        return done(start);
      }
      const goes = (outcome: UserActionOutcome | FwaiJobsError) => {
        if (isJobsError(outcome)) return outcome;
        const detail = withJob(outcome.jobs.get(start.job.id)!, {}, { goneOnAt: now });
        return { ...outcome, jobs: new Map(outcome.jobs).set(start.job.id, detail) };
      };
      if (isOpen(start)) {
        return goes(
          done(start, {
            ask: `Your user asks you to go on with ${label} ${start.job.body.name} now${start.job.reason === null ? "" : ` (${start.job.reason})`}. Read it, then have its owner go on or give it a new one.`,
          }),
        );
      }
      if (start.job.judgment === "done") {
        return goes(
          by([{ op: "reopen" }], {
            ask: `Your user took ${label} ${start.job.body.name} up again in the job list; it was done. Read it, then have its owner go on or give it a new one.`,
          }),
        );
      }
      return goes(
        by([{ op: "reopen" }], {
          askIfNeeded: `${label} ${start.job.body.name} was ${start.job.judgment}. ${TAKEN_UP_AGAIN}`,
        }),
      );
    }
    case "cancel_step": {
      if (!isOpen(start)) return ended;
      const step = itemsOf(start, "step").find(({ ref }) => ref === action.step);
      if (step === undefined) return error("not_found", `There is no step ${action.step}.`);
      if (step.status === "done" || step.status === "cancelled") {
        return error("changed", `That step is ${step.status} already.`);
      }
      return done(
        reportSteps(start, [{ key: action.step, status: "cancelled" }], "user", now),
        runningRuns(start).some((run) => run.step === action.step) ? { stopStep: action.step } : {},
      );
    }
    case "chain":
      return by([{ op: "chain", to: action.to }]);
    case "unchain":
      return by([{ op: "unchain" }]);
    case "seen":
      return done(withJob(start, { seenAt: now }));
  }
};
