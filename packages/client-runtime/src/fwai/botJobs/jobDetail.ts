// fwai: one of fwai Bot's jobs as every client shows it in full: its steps as a line, and its open
// questions as the same choices the Bot's cards have.
import type {
  FwaiJobAnswer,
  FwaiJobItemId,
  FwaiJobQuestion,
  FwaiJobRecord,
  FwaiJobSummary,
  FwaiJobTimelineEntry,
} from "@t3tools/contracts";

import {
  answeredInlineQuestionCount,
  everyInlineQuestionHasRecommendation,
  type InlineOptionsAnswers,
  type InlineOptionsQuestion,
  inlineOptionsSendOnPick,
  inlineOtherAnswer,
  NO_INLINE_OPTIONS_ANSWERS,
  recommendedInlineAnswers,
} from "../inlineOptions/inlineOptions.ts";

export interface FwaiJobStep extends FwaiJobTimelineEntry {
  readonly parts: ReadonlyArray<FwaiJobTimelineEntry>;
}
export type FwaiJobStepBlock =
  | { readonly kind: "step"; readonly step: FwaiJobStep }
  /** Under way at the same time. */
  | { readonly kind: "together"; readonly steps: ReadonlyArray<FwaiJobStep> }
  /** Done one after the other, long enough to be shown as one line. */
  | { readonly kind: "folded"; readonly steps: ReadonlyArray<FwaiJobStep> };

const FOLD_OVER = 5;

/**
 * The job's steps in the order they began. An owner that reports none leaves its turns to show, and
 * a question that holds up no step in particular stands for itself while it is open.
 */
export function jobStepBlocks(record: Pick<FwaiJobRecord, "timeline">): FwaiJobStepBlock[] {
  const steps = record.timeline.filter(({ kind }) => kind === "step");
  const onStep = steps.some((step) => step.waiting === true);
  const shown = record.timeline.filter(
    (entry) =>
      (entry.kind === "step" && entry.parentId === undefined) ||
      (entry.kind === "run" && steps.length === 0) ||
      (entry.kind === "question" && entry.waiting === true && !onStep),
  );
  const blocks: Array<FwaiJobStepBlock> = [];
  const whole = shown.map((entry) => ({
    ...entry,
    parts: steps.filter((step) => step.parentId === entry.id),
  }));
  const running = whole.filter((step) => step.status === "running" && step.waiting !== true);
  let done: Array<FwaiJobStep> = [];
  const flush = () => {
    if (done.length > FOLD_OVER) blocks.push({ kind: "folded", steps: done });
    else for (const step of done) blocks.push({ kind: "step", step });
    done = [];
  };
  for (const step of whole) {
    if (step.status === "done") {
      done.push(step);
      continue;
    }
    flush();
    if (running.length < 2 || !running.includes(step)) blocks.push({ kind: "step", step });
    else if (step === running[0]) blocks.push({ kind: "together", steps: running });
  }
  flush();
  return blocks;
}

type People = Pick<FwaiJobRecord, "people"> & { readonly job: Pick<FwaiJobSummary, "owner"> };

/** Everyone who worked on it but its owner, whose conversation the job's own link leads to. */
export const jobOthers = ({ people, job }: People): FwaiJobRecord["people"] =>
  people.filter(({ threadId }) => threadId !== job.owner?.threadId);

/** The owner's name where it says more than the job's does. */
export const jobOwnerName = ({
  people,
  job,
}: People & { readonly job: Pick<FwaiJobSummary, "name"> }): string | null => {
  const title = people.find(({ threadId }) => threadId === job.owner?.threadId)?.title;
  return title === undefined || title.trim() === job.name.trim() ? null : title;
};

const partKey = (question: FwaiJobQuestion, part: string) => `${question.item}:${part}`;

/** An open question's parts as the options cards know them; answers are kept under their ids. */
export const jobQuestionChoices = (
  question: FwaiJobQuestion,
): ReadonlyArray<InlineOptionsQuestion> =>
  question.parts.map((part) => ({
    id: partKey(question, part.id),
    label: part.text,
    multiple: part.multiple,
    options: part.options.map((option) => ({
      label: option.label,
      recommended: option.recommended === true,
      ...(option.description === undefined ? {} : { description: option.description }),
    })),
  }));

/** What can be sent: the questions every part of which has an answer. */
export const jobAnswers = (
  questions: ReadonlyArray<FwaiJobQuestion>,
  answers: InlineOptionsAnswers,
): ReadonlyArray<FwaiJobAnswer> =>
  questions.flatMap((question) => {
    const parts = question.parts.flatMap((part) => {
      const key = partKey(question, part.id);
      const other = inlineOtherAnswer(answers, key);
      const picks = answers.selections[key] ?? [];
      if (other !== null) return [{ id: part.id, picks: [], other }];
      return picks.length === 0 ? [] : [{ id: part.id, picks }];
    });
    return question.status === "open" && parts.length === question.parts.length && parts.length > 0
      ? [{ item: question.item, parts }]
      : [];
  });

/** What a client keeps while the user answers a job's questions. */
export interface JobAnswersDraft {
  readonly answers: InlineOptionsAnswers;
  /** Taken by the server, though the job as it was read last does not say so yet. */
  readonly sent: ReadonlySet<FwaiJobItemId>;
}
export const NO_JOB_ANSWERS: JobAnswersDraft = {
  answers: NO_INLINE_OPTIONS_ANSWERS,
  sent: new Set(),
};
export const withSentAnswers = (
  draft: JobAnswersDraft,
  sent: ReadonlyArray<FwaiJobAnswer>,
): JobAnswersDraft => ({
  ...draft,
  sent: new Set([...draft.sent, ...sent.map(({ item }) => item)]),
});

export interface JobAnswering {
  readonly parts: ReadonlyArray<{
    readonly question: FwaiJobQuestion;
    readonly choice: InlineOptionsQuestion;
  }>;
  readonly answeredParts: number;
  /** What Send sends: some of the questions, if not all. */
  readonly ready: ReadonlyArray<FwaiJobAnswer>;
  /** A pick is the answer: there is one question, with options to pick one of. */
  readonly sendOnPick: boolean;
  /** Every part's recommended option; null unless each has one and they are several. */
  readonly recommended: InlineOptionsAnswers | null;
}

/** The open questions of a job with what the user has picked for them so far. */
export function jobAnswering(
  questions: ReadonlyArray<FwaiJobQuestion>,
  { answers, sent }: JobAnswersDraft,
): JobAnswering {
  const open = questions.filter(({ status }) => status === "open");
  const parts = open.flatMap((question) =>
    jobQuestionChoices(question).map((choice) => ({ question, choice })),
  );
  const choices = parts.map(({ choice }) => choice);
  return {
    parts,
    answeredParts: answeredInlineQuestionCount(choices, answers),
    ready: jobAnswers(
      open.filter(({ item }) => !sent.has(item)),
      answers,
    ),
    sendOnPick: inlineOptionsSendOnPick(choices) && choices[0]!.options.length > 0,
    recommended:
      choices.length > 1 && everyInlineQuestionHasRecommendation(choices)
        ? recommendedInlineAnswers(choices)
        : null,
  };
}

/**
 * The answers after a click on an option that is the whole answer. Clicked again after a send that
 * failed it is sent again, where a click elsewhere would take the pick back.
 */
export const pickedAnswer = (
  choice: InlineOptionsQuestion,
  label: string,
): InlineOptionsAnswers => ({
  selections: { [choice.id]: [label] },
  custom: {},
});
