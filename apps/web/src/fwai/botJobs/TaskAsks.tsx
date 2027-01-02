// fwai: what a task further down waits on the user for, in the threads above it and in its job's
// details. It is the asking thread's own card, answered there; when it is settled anywhere it is
// gone here too.
import { useAtomValue } from "@effect/atom-react";
import {
  askFrom,
  ASK_LATE_CLOSE,
  askLateText,
  asksInView,
  askTask,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobAsks";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type FwaiJobAsk,
  type FwaiJobId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { SecretRequestCard } from "../../components/chat/SecretRequestCard";
import { useFwaiApprovalAccess } from "../../components/chat/useFwaiApprovalAccess";
import { ChildQuestion } from "../../components/personalAgent/ChildThreadQuestions";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { textDirection } from "../../textDirection";
import { InlineButton } from "../../components/ui/button";
import { FwaiConfirmCardView } from "../confirmCards/FwaiConfirmCardView";
import {
  useFwaiCanAnswerConfirmCards,
  useFwaiConfirmCardAnswer,
} from "../confirmCards/useFwaiConfirmCards";
import { ChildApproval } from "../decisionCard/FwaiChildApproval";
import { AskAnswerContext, jobAsks, useAskAnswer } from "./taskAsksState";

/** The user has just answered, but not in time. */
function Late(props: {
  readonly ask: FwaiJobAsk;
  readonly ended: NonNullable<FwaiJobAsk["ended"]>;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  return (
    <p role="status" className="flex flex-wrap gap-x-2 px-3 py-1 text-xs text-muted-foreground">
      <span className="min-w-0 wrap-anywhere">{askLateText(props.ask, props.ended, m)}</span>
      <InlineButton onClick={props.onClose}>{m(ASK_LATE_CLOSE)}</InlineButton>
    </p>
  );
}

function ConfirmAsk(props: {
  readonly environmentId: EnvironmentId;
  readonly what: Extract<FwaiJobAsk["what"], { kind: "confirm" }>;
  readonly title: string;
}) {
  const { card } = props.what;
  const canAnswer = useFwaiCanAnswerConfirmCards(props.environmentId);
  const { respond, busy } = useFwaiConfirmCardAnswer(props.environmentId);
  const onAnswer = useAskAnswer();
  return (
    <FwaiConfirmCardView
      card={card}
      canAnswer={canAnswer}
      busy={busy.includes(card.cardId)}
      onAnswer={(decision) =>
        void respond(card, decision).then((result) => {
          if (result !== undefined && !isAtomCommandInterrupted(result)) {
            onAnswer?.(result._tag === "Success");
          }
        })
      }
      title={props.title}
    />
  );
}

/** A permission or question, whose content its own thread has. */
function RequestAsk({
  thread,
  ask,
}: {
  readonly thread: ScopedThreadRef;
  readonly ask: FwaiJobAsk;
}) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const { canRespond } = useFwaiApprovalAccess(thread, canOperate);
  const { title } = ask;
  if (ask.what.kind === "question") {
    const userInput = pending?.userInputs.find(({ requestId }) => requestId === ask.id);
    return userInput === undefined ? null : <ChildQuestion entry={{ thread, title, userInput }} />;
  }
  const approval = pending?.approvals.find(({ requestId }) => requestId === ask.id);
  return approval === undefined ? null : (
    <ChildApproval entry={{ thread, title, approval }} canRespond={canRespond} />
  );
}

function TaskAsk({
  environmentId,
  ask,
  onAnswered,
}: {
  readonly environmentId: EnvironmentId;
  readonly ask: FwaiJobAsk;
  readonly onAnswered: (id: string, taken: boolean) => void;
}) {
  const m = useMessages();
  if (ask.ended !== undefined) {
    return <Late ask={ask} ended={ask.ended} onClose={() => onAnswered(ask.id, true)} />;
  }
  const { what } = ask;
  const task = askTask(ask, m);
  let card: ReactNode = null;
  if (what.kind === "secret") {
    card =
      what.item.type === "secret_request" ? (
        <SecretRequestCard environmentId={environmentId} item={what.item} visibility="local" />
      ) : null;
  } else if (what.kind === "confirm") {
    card = <ConfirmAsk environmentId={environmentId} what={what} title={askFrom(ask, m)} />;
  } else {
    card = <RequestAsk thread={{ environmentId, threadId: ask.threadId }} ask={ask} />;
  }
  return (
    <section aria-label={askFrom(ask, m)} data-task-ask={what.kind} className="min-w-0">
      {what.kind === "secret" || task !== null ? (
        <p className="mb-1 flex min-w-0 flex-wrap gap-x-2 px-3 text-xs">
          {what.kind === "secret" ? (
            <span dir={textDirection(ask.title)} className="min-w-0 font-medium wrap-anywhere">
              {askFrom(ask, m)}
            </span>
          ) : null}
          {task === null ? null : (
            <span className="min-w-0 text-muted-foreground wrap-anywhere">{task}</span>
          )}
        </p>
      ) : null}
      <AskAnswerContext value={(taken) => onAnswered(ask.id, taken)}>{card}</AskAnswerContext>
    </section>
  );
}

/** What of `asks` is there to see, and how each says whether an answer sent from here was taken. */
function useAsksInView<Placed>(asks: ReadonlyArray<Placed>, askOf: (placed: Placed) => FwaiJobAsk) {
  // Answers sent from here that were refused: another came first.
  const [refused, setRefused] = useState<ReadonlySet<string>>(() => new Set());
  const onAnswered = (id: string, taken: boolean) =>
    setRefused((known) =>
      taken === !known.has(id)
        ? known
        : new Set(taken ? [...known].filter((one) => one !== id) : [...known, id]),
    );
  return { shown: asksInView(asks, askOf, refused), onAnswered };
}

const keyOf = ({ id, threadId }: FwaiJobAsk, environmentId: EnvironmentId) =>
  JSON.stringify([environmentId, threadId, id]);

/** Above a thread's composer: what the tasks below it, however deep, wait on the user for. */
export function TaskAsks({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { shown, onAnswered } = useAsksInView(
    useAtomValue(jobAsks.placedAtom(threadRef)),
    ({ ask }) => ask,
  );
  if (shown.length === 0) return null;
  return (
    <div
      data-task-asks=""
      className="mb-2 flex max-h-[min(24rem,45dvh)] flex-col gap-2 overflow-y-auto"
    >
      {shown.map(({ environmentId, ask }) => (
        <TaskAsk
          key={keyOf(ask, environmentId)}
          environmentId={environmentId}
          ask={ask}
          onAnswered={onAnswered}
        />
      ))}
    </div>
  );
}

/** The same in the details of the job they hold up. */
export function JobTaskAsks({
  environmentId,
  job,
}: {
  readonly environmentId: EnvironmentId;
  readonly job: FwaiJobId;
}) {
  const { shown, onAnswered } = useAsksInView(
    useAtomValue(jobAsks.ofJobAtom(environmentId, job)),
    (ask) => ask,
  );
  return shown.map((ask) => (
    <TaskAsk
      key={keyOf(ask, environmentId)}
      environmentId={environmentId}
      ask={ask}
      onAnswered={onAnswered}
    />
  ));
}
