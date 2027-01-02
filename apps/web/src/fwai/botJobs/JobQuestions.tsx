// fwai: what one of fwai Bot's jobs asks the user, answered in the job's own thread or where it is
// shown in full. One answer settles the question everywhere it shows.
import { useAtomValue } from "@effect/atom-react";
import { JOB_COPY, jobText } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import {
  jobAnswering,
  jobQuestionChoices,
  NO_JOB_ANSWERS,
  pickedAnswer,
  withSentAnswers,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobDetail";
import { jobOwnedBy } from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import {
  inlineAnswersFromMessage,
  type InlineOptionsAnswers,
  type InlineOptionsQuestion,
  NO_INLINE_OPTIONS_ANSWERS,
  pickInlineOption,
  setInlineOtherText,
  toggleInlineOther,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import type { FwaiJobId, FwaiJobQuestion, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { InlineOptionsChoices } from "../inlineOptions/InlineOptionsChoices";
import { botJobs, type JobsAccess, useJobsAccess } from "./botJobsState";
import { useApplyJob } from "./jobActions";
import { JOB_TEXT, Waited } from "./JobLook";

/** The picks for a job's questions, and sending those that are answered in full. */
function useJobAnswers(
  windowRef: Pick<ScopedThreadRef, "environmentId">,
  job: FwaiJobId,
  questions: ReadonlyArray<FwaiJobQuestion>,
) {
  const apply = useApplyJob(windowRef.environmentId);
  const [draft, setDraft] = useState(NO_JOB_ANSWERS);
  const [sending, setSending] = useState(false);
  const change = (answers: InlineOptionsAnswers) => setDraft((was) => ({ ...was, answers }));
  const send = async (picked?: InlineOptionsAnswers) => {
    const { ready } = jobAnswering(questions, { ...draft, answers: picked ?? draft.answers });
    if (ready.length === 0 || sending) return;
    setSending(true);
    // After a failure the marks are there for a retry; what was taken is not sent again.
    if (await apply(job, { type: "answer", answers: ready })) {
      setDraft((was) => withSentAnswers(was, ready));
    }
    setSending(false);
  };
  return { ...jobAnswering(questions, draft), ...draft, sending, change, send };
}

function Choices({
  question,
  answers,
  enabled,
  closed = false,
  heading,
  onChange,
  onPick,
}: {
  readonly question: InlineOptionsQuestion;
  readonly answers: InlineOptionsAnswers;
  readonly enabled: boolean;
  readonly closed?: boolean;
  readonly heading: ReactNode;
  readonly onChange: (next: InlineOptionsAnswers) => void;
  /** Instead of `onChange`, where a pick is the whole answer. */
  readonly onPick?: ((label: string) => void) | undefined;
}) {
  const headingId = useId();
  return (
    <div className="min-w-0">
      <p id={headingId} className="mb-1.5 text-sm font-medium whitespace-pre-line wrap-anywhere">
        {heading}
      </p>
      <div
        role={question.multiple || question.options.length === 0 ? "group" : "radiogroup"}
        aria-labelledby={headingId}
        className="flex flex-col gap-0.5 rounded-lg border border-border/70 bg-popover p-1"
      >
        <InlineOptionsChoices
          question={question}
          answers={answers}
          enabled={enabled}
          closed={closed}
          onPick={onPick ?? ((label) => onChange(pickInlineOption(question, answers, label)))}
          onToggleOther={() => onChange(toggleInlineOther(question, answers))}
          onOtherText={(text) => onChange(setInlineOtherText(question, answers, text))}
        />
      </div>
    </div>
  );
}

/** The open questions where the job is shown in full: picked first, then sent, some at a time. */
export function OpenQuestions({
  windowRef,
  job,
  questions,
  waitingSince,
  access,
}: {
  readonly windowRef: ScopedThreadRef;
  readonly job: FwaiJobId;
  readonly questions: ReadonlyArray<FwaiJobQuestion>;
  readonly waitingSince: number;
  readonly access: JobsAccess;
}) {
  const gt = useGT();
  const m = useMessages();
  const { answers, change, ready, recommended, send, sending, sent } = useJobAnswers(
    windowRef,
    job,
    questions,
  );
  const total = questions.length;
  const enabled = access.canChange && !sending;
  return (
    <section
      aria-label={m(JOB_COPY.answerSome)}
      data-bot-job-answers=""
      className="rounded-xl border border-border/70"
    >
      <div className="flex justify-between gap-3 px-3 pt-3 text-xs">
        <span className={cn("font-semibold", JOB_TEXT.waiting_for_user)}>
          {total === 1 ? (
            m(JOB_COPY.answerSome)
          ) : (
            <T>
              <Var>{total}</Var> questions waiting for your answer
            </T>
          )}
        </span>
        <span className="text-muted-foreground tabular-nums">
          <Waited since={waitingSince} />
        </span>
      </div>
      <ol className="flex flex-col gap-4 p-3">
        {questions.map((question, index) => (
          <li key={question.item} className="flex flex-col gap-3">
            {jobQuestionChoices(question).map((part, at) => (
              <Choices
                key={part.id}
                question={part}
                answers={answers}
                enabled={enabled && !sent.has(question.item)}
                heading={total > 1 && at === 0 ? `${index + 1}. ${part.label}` : part.label}
                onChange={change}
              />
            ))}
          </li>
        ))}
      </ol>
      <div className="sticky bottom-0 flex flex-wrap items-center gap-2 rounded-b-xl border-t border-border/70 bg-popover px-3 py-2.5 text-xs text-muted-foreground">
        <span className="min-w-32 flex-1">
          {access.offline
            ? m(jobText.offlineAnswer(access.computer))
            : total === 1
              ? null
              : m(jobText.answered(ready.length, total))}
        </span>
        {recommended === null ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={!enabled}
            onClick={() => change(recommended)}
          >
            {m(JOB_COPY.selectRecommended)}
          </Button>
        )}
        <Button size="sm" disabled={!enabled || ready.length === 0} onClick={() => void send()}>
          {total > 1 && ready.length > 0
            ? gt`Send (${{ answered: ready.length }}/${{ total }})`
            : gt({ context: "verb, sends the answer" })`Send`}
        </Button>
      </div>
    </section>
  );
}

/** The job a thread does; null for any other thread, and wherever the user has no jobs. */
export function useOwnedJob(threadRef: ScopedThreadRef | null): FwaiJobId | null {
  return useAtomValue(
    botJobs.listAtom(threadRef?.environmentId ?? ("" as ScopedThreadRef["environmentId"])),
    (list) =>
      threadRef === null || list === null
        ? null
        : (jobOwnedBy(list.jobs.values(), threadRef.threadId)?.id ?? null),
  );
}

/**
 * What the Bot asked about the job of this thread, at the end of the thread: the user came here
 * from the list to answer. Its own question tool has its card over the composer already.
 */
export function OwnerQuestions({
  threadRef,
  job,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly job: FwaiJobId;
}) {
  const gt = useGT();
  const m = useMessages();
  const access = useJobsAccess(threadRef.environmentId);
  const { data } = useEnvironmentQuery(
    botJobs.record({ environmentId: threadRef.environmentId, input: { job } }),
    m,
  );
  // One answered while it is on screen stays, with its answer, instead of going away at once.
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const asked = (data?.questions ?? []).filter(({ threadId }) => threadId === undefined);
  const open = asked.filter(({ status }) => status === "open");
  if (open.some(({ item }) => !seen.has(item)))
    setSeen(new Set([...seen, ...open.map(({ item }) => item)]));
  const { answers, change, parts, ready, recommended, send, sending, sendOnPick, sent } =
    useJobAnswers(threadRef, job, open);
  const shown = asked.filter(
    ({ item, status }) => status === "open" || (status === "answered" && seen.has(item)),
  );
  if (shown.length === 0) return null;
  const typed = parts.some(({ choice }) => choice.id in answers.custom);
  const enabled = access.canChange && !sending;
  return (
    <div className="chat-content-lane">
      <section
        aria-label={m(JOB_COPY.answerSome)}
        data-bot-job-questions
        className="my-3 flex flex-col gap-3"
      >
        {shown.map((question) =>
          jobQuestionChoices(question).map((part) => (
            <Choices
              key={part.id}
              question={part}
              answers={question.status === "open" ? answers : givenAnswer(question, part)}
              enabled={enabled && question.status === "open" && !sent.has(question.item)}
              closed={question.status !== "open"}
              heading={part.label}
              onChange={change}
              onPick={
                sendOnPick
                  ? (label) => {
                      const picked = pickedAnswer(part, label);
                      change(picked);
                      void send(picked);
                    }
                  : undefined
              }
            />
          )),
        )}
        {access.offline && open.length > 0 ? (
          <p className="text-xs text-muted-foreground">
            {m(jobText.offlineAnswer(access.computer))}
          </p>
        ) : null}
        {open.length > 0 && (!sendOnPick || typed) ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {recommended === null ? null : (
              <Button
                size="sm"
                variant="outline"
                disabled={!enabled}
                onClick={() => change(recommended)}
              >
                {m(JOB_COPY.selectRecommended)}
              </Button>
            )}
            <Button size="sm" disabled={!enabled || ready.length === 0} onClick={() => void send()}>
              {gt`Send (${{ answered: ready.length }}/${{ total: open.length }})`}
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}

/** The recorded answer as marks on the options it names, or as the user's own words. */
const givenAnswer = (
  question: FwaiJobQuestion,
  part: InlineOptionsQuestion,
): InlineOptionsAnswers =>
  question.answer === undefined
    ? NO_INLINE_OPTIONS_ANSWERS
    : // Under a name of one word: the question's own may take several lines.
      inlineAnswersFromMessage(
        [{ ...part, label: "answer" }],
        `answer: ${question.answer.replace(/\s+/gu, " ")}`,
      );
