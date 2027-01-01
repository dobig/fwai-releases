// fwai: the open questions of one of fwai Bot's jobs, answered in its details or at the end of its
// owner's conversation. Both go through the job, which tells the Bot and closes the chat's card.
import {
  pickInlineOption,
  setInlineOtherText,
  toggleInlineOther,
  type InlineOptionsAnswers,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import {
  jobAnswering,
  NO_JOB_ANSWERS,
  pickedAnswer,
  withSentAnswers,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobDetail";
import type {
  EnvironmentId,
  FwaiJobQuestion,
  FwaiJobSummary,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../state/query";
import { revealAboveKeyboard } from "../inlineOptions/fwaiInlineOptionsFeed";
import { OptionsCard, type RevealInput } from "../inlineOptions/OptionsCard";
import { botJobs, useJobsOnline } from "./botJobsState";
import { useApplyToJob } from "./useJobActions";

export type JobAnswering = ReturnType<typeof useJobAnswering>;

export function useJobAnswering(
  environmentId: EnvironmentId,
  job: FwaiJobSummary | null,
  questions: ReadonlyArray<FwaiJobQuestion>,
) {
  const apply = useApplyToJob(environmentId);
  const [draft, setDraft] = useState(NO_JOB_ANSWERS);
  const [sending, setSending] = useState(false);
  const send = async (answers: InlineOptionsAnswers) => {
    const { ready } = jobAnswering(questions, { ...draft, answers });
    if (job === null || sending || ready.length === 0) return;
    setSending(true);
    if (await apply(job, { type: "answer", answers: ready })) {
      setDraft((was) => withSentAnswers(was, ready));
    }
    setSending(false);
  };
  return {
    ...jobAnswering(questions, draft),
    ...draft,
    sending,
    change: (answers: InlineOptionsAnswers) => setDraft((was) => ({ ...was, answers })),
    send: (picked?: InlineOptionsAnswers) => void send(picked ?? draft.answers),
  };
}

/** One part's card; `sendOnPick` answers at once, as a lone choice in a conversation does. */
export function JobQuestionCard(props: {
  readonly answering: JobAnswering;
  readonly part: JobAnswering["parts"][number];
  readonly title: string;
  readonly online: boolean;
  readonly sendOnPick?: boolean;
  readonly reveal?: RevealInput;
}) {
  const { answering, part, title, online, sendOnPick = false } = props;
  const { answers, change, send } = answering;
  const { choice, question } = part;
  return (
    <OptionsCard
      question={choice}
      title={title}
      answers={answers}
      answerable
      enabled={online && !answering.sending && !answering.sent.has(question.item)}
      onPick={(label) => {
        const picked = sendOnPick
          ? pickedAnswer(choice, label)
          : pickInlineOption(choice, answers, label);
        change(picked);
        if (sendOnPick) send(picked);
      }}
      onToggleOther={() => change(toggleInlineOther(choice, answers))}
      onOtherText={(text) => change(setInlineOtherText(choice, answers, text))}
      reveal={props.reveal}
    />
  );
}

const NO_JOB = Atom.make<FwaiJobSummary | null>(null);
/** The job a thread does that has something open to ask; null for the Bot's window and others. */
const askingJobAtom = Atom.family((threadKey: string) => {
  const [environmentId, threadId] = JSON.parse(threadKey) as [EnvironmentId, string];
  return Atom.make((get): FwaiJobSummary | null => {
    for (const job of get(botJobs.listAtom(environmentId))?.jobs.values() ?? []) {
      if (job.owner?.threadId === threadId && job.openQuestions > 0) return job;
    }
    return null;
  });
});

/**
 * At the end of the conversation of a job's owner: what the Bot asks about the job. What the owner
 * asked with its own question tool shows in the card that tool always had.
 */
export function JobThreadQuestions(props: { readonly threadRef: ScopedThreadRef | null }) {
  const { threadRef } = props;
  const job = useAtomValue(
    threadRef === null
      ? NO_JOB
      : askingJobAtom(JSON.stringify([threadRef.environmentId, threadRef.threadId])),
  );
  return threadRef === null || job === null ? null : (
    <AskedInThread key={job.id} threadRef={threadRef} job={job} />
  );
}

function AskedInThread(props: {
  readonly threadRef: ScopedThreadRef;
  readonly job: FwaiJobSummary;
}) {
  const { threadRef, job } = props;
  const { environmentId } = threadRef;
  const gt = useGT();
  const online = useJobsOnline(environmentId);
  const record = useEnvironmentQuery(botJobs.record({ environmentId, input: { job: job.id } }));
  const answering = useJobAnswering(
    environmentId,
    job,
    record.data?.questions.filter(({ threadId }) => threadId === undefined) ?? [],
  );
  const { parts } = answering;
  if (parts.length === 0) return null;
  const { sendOnPick } = answering;
  const typing = parts.some(
    ({ choice }) => choice.options.length === 0 || choice.id in answering.answers.custom,
  );
  return (
    <View className="pt-2 pb-3">
      <Text textRole="footnote" className="px-1 pb-1 text-foreground-muted">
        {gt`“${{ name: job.name }}” needs your answer`}
      </Text>
      {parts.map((part) => (
        <JobQuestionCard
          key={part.choice.id}
          answering={answering}
          part={part}
          title={part.choice.label}
          online={online}
          sendOnPick={sendOnPick}
          reveal={(input) =>
            revealAboveKeyboard(scopedThreadKey(environmentId, threadRef.threadId), input)
          }
        />
      ))}
      {sendOnPick && !typing ? null : (
        <View className="flex-row justify-end pt-1">
          <Button
            size="compact"
            tone="primary"
            label={gt`Send (${{ answered: answering.answeredParts }}/${{ total: parts.length }})`}
            loading={answering.sending}
            disabled={!online || answering.ready.length === 0}
            onPress={() => answering.send()}
          />
        </View>
      )}
    </View>
  );
}
