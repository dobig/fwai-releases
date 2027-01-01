import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { PersonalAgentChildQuestion } from "@t3tools/client-runtime/state/personal-agent";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { seedUserInputDraftAnswers } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type ProviderUserInputAnswers,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { useContext, useState } from "react";

import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { AskAnswerContext, useWithoutTaskAsks } from "../../fwai/botJobs/taskAsksState";
import { personalAgentChildQuestionsAtom } from "../../state/personalAgent";
import { useEnvironmentScope } from "../../state/session";
import { threadCapabilitiesAtom, threadCapabilitiesKey } from "../../state/sharing";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export function ChildQuestion({ entry }: { entry: PersonalAgentChildQuestion }) {
  const gt = useGT();
  const messages = useMessages();
  const { thread, userInput } = entry;
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const capabilities = useAtomValue(threadCapabilitiesAtom(threadCapabilitiesKey(thread)));
  const canAnswer = canOperate && capabilities.sendMessages && capabilities.answerQuestions;
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(userInput.questions, {}),
  );
  const [questionIndex, setQuestionIndex] = useState(0);
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onAnswer = useContext(AskAnswerContext);
  const progress = derivePendingUserInputProgress(userInput.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const disabled = !canAnswer || responding || userInput.responseCapability === "not_resumable";

  const run = async (
    send: () => Promise<AtomCommandResult<unknown, unknown>>,
    fallback: string,
  ) => {
    if (disabled) return;
    setResponding(true);
    setError(null);
    const result = await send();
    if (!isAtomCommandInterrupted(result)) onAnswer?.(result._tag === "Success");
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(errorDisplayMessage(failure, messages) ?? fallback);
    }
    setResponding(false);
  };
  const submit = () => {
    const built = buildPendingUserInputAnswers(userInput.questions, answers);
    if (built === null) return;
    void run(
      () =>
        respond({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.threadId,
            requestId: userInput.requestId,
            answers: built as ProviderUserInputAnswers,
          },
        }),
      gt`Failed to submit user input.`,
    );
  };
  const advance = () => {
    if (progress.isLastQuestion) submit();
    else if (progress.canAdvance) setQuestionIndex(progress.questionIndex + 1);
  };
  const updateDraft = (
    questionId: string,
    change: (draft: PendingUserInputDraftAnswer | undefined) => PendingUserInputDraftAnswer,
  ) => setAnswers((existing) => ({ ...existing, [questionId]: change(existing[questionId]) }));

  return (
    <section
      aria-label={gt`Question from ${{ title: entry.title }}`}
      className="rounded-lg border border-border bg-background py-2 text-xs"
    >
      <p className="mb-1 px-3 font-medium">
        <T>
          Question from <Var>{entry.title}</Var>
        </T>
      </p>
      {/* Digit shortcuts belong to the window's own question, so neither they nor their keycaps show here. */}
      <div className="[&_span:has(>kbd)]:hidden">
        <BackgroundThreadContext value>
          <ComposerPendingUserInputPanel
            pendingUserInputs={[userInput]}
            cwd={undefined}
            threadRef={thread}
            disabled={!canAnswer}
            respondingRequestIds={responding ? [userInput.requestId] : []}
            answers={answers}
            questionIndex={progress.questionIndex}
            onToggleOption={(questionId, optionValue) => {
              const question = userInput.questions.find((candidate) => candidate.id === questionId);
              if (question === undefined || disabled) return false;
              updateDraft(questionId, (draft) =>
                togglePendingUserInputOptionSelection(question, draft, optionValue),
              );
              return true;
            }}
            onAdvance={advance}
            onDismiss={(requestId) =>
              void run(
                () =>
                  dismiss({
                    environmentId: thread.environmentId,
                    input: { threadId: thread.threadId, requestId },
                  }),
                gt`Failed to dismiss the question.`,
              )
            }
          />
        </BackgroundThreadContext>
      </div>
      <div className="flex flex-col gap-2 px-3 pt-1">
        {activeQuestion !== null && activeQuestion.allowCustomAnswer !== false ? (
          <Textarea
            size="sm"
            rows={2}
            disabled={disabled}
            value={progress.customAnswer}
            placeholder={gt`Type your answer`}
            onChange={(event) => {
              const text = event.currentTarget.value;
              updateDraft(activeQuestion.id, (draft) =>
                setPendingUserInputCustomAnswer(activeQuestion, draft, text),
              );
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              advance();
            }}
          />
        ) : null}
        <div className="flex items-center justify-end gap-2">
          {progress.questionIndex > 0 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={responding}
              onClick={() => setQuestionIndex(progress.questionIndex - 1)}
            >
              {gt({ context: "button that goes to the previous question" })`Previous`}
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={
              disabled || (progress.isLastQuestion ? !progress.isComplete : !progress.canAdvance)
            }
            onClick={advance}
          >
            {responding
              ? gt`Submitting...`
              : !progress.isLastQuestion
                ? gt`Next question`
                : progress.questionIndex > 0
                  ? gt`Submit answers`
                  : gt`Submit answer`}
          </Button>
        </div>
        {error !== null ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** Above the personal agent's composer: what its tasks ask the user. */
export function ChildThreadQuestions({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const questions = useWithoutTaskAsks(
    threadRef,
    useAtomValue(personalAgentChildQuestionsAtom(threadRef)),
  );
  if (questions.length === 0) return null;
  return (
    // The window's own question drawer (at most 40dvh) sits below this list, so the list gives it room.
    <div className="mx-auto flex max-h-[40dvh] w-full max-w-3xl flex-col gap-2 overflow-y-auto px-4 pt-3 pb-2 group-has-data-[chat-composer-top-drawer]/composer-stack:max-h-[min(40dvh,max(7rem,calc(60dvh-14rem)))]">
      {questions.map((entry) => (
        <ChildQuestion
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.userInput.requestId,
          ])}
          entry={entry}
        />
      ))}
    </div>
  );
}
