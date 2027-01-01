// fwai: Focus's cards for what waits on the user: a group of routine approvals answered with one
// tap, an approval or question answered on its card, and a one-line row for anything answered in
// its thread. A card for a request this session may not answer shows no action buttons.
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { FocusApprovalGroup } from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import { focusQuestionAccess } from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import type {
  FocusBatchDecision,
  FocusBatchTarget,
} from "@t3tools/client-runtime/fwai/focus/focusBatch";
import type { FocusAttention } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import type {
  FocusApprovalCard,
  FocusDecision,
} from "@t3tools/client-runtime/fwai/focus/focusDecisions";
import {
  buildPendingUserInputAnswers,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ProviderUserInputAnswers, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, ReplyIcon } from "lucide-react";
import { useState } from "react";

import { ApprovalWhat } from "../decisionCard/ApprovalWhat";
import { approvalReasonText } from "@t3tools/client-runtime/fwai/approval-reason";
import type { MessageResolver } from "../../i18n/messages";
import { ComposerPendingApprovalActions } from "../../components/chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../../components/chat/PushHooksApprovalDetails";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  FWAI_DECISION_COPY,
  FwaiDecisionCard,
  FwaiDecisionCardActions,
  FwaiDecisionCardBox,
  FwaiDecisionMoreMenu,
} from "../decisionCard/FwaiDecisionCard";
import type { useFocusActions } from "./focusActions";
import { FOCUS_COPY, FOCUS_REASON_COPY, focusCount } from "./focusCopy";
import { focusAccessAtom } from "./focusState";
import { commandGroupTitle, directChoiceQuestion, distinctDetails } from "./focusView";

type FocusActions = ReturnType<typeof useFocusActions>;

/** Commands shown under a collapsed group before "+N". */
const GROUP_PREVIEW = 3;

export const batchTargetKey = (target: FocusBatchTarget) =>
  JSON.stringify([target.ref.environmentId, target.ref.threadId, target.requestId]);

export const entryTarget = (entry: FocusApprovalCard): FocusBatchTarget => ({
  ref: entry.ref,
  requestId: entry.approval.requestId,
});

export function failureText(
  result: AtomCommandResult<unknown, unknown>,
  m: MessageResolver,
  fallback: Parameters<MessageResolver>[0] = FOCUS_COPY.notAnswered,
): string | null {
  if (result._tag === "Success") return null;
  if (isAtomCommandInterrupted(result)) return m(fallback);
  return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(fallback);
}

function useOpenThread() {
  const navigate = useNavigate();
  return (ref: ScopedThreadRef) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
}

function TitleButton(props: { readonly attention: FocusAttention; readonly className?: string }) {
  const open = useOpenThread();
  return (
    <button
      type="button"
      onClick={() => open(props.attention.asker)}
      className={cn(
        "min-w-0 cursor-pointer truncate text-left text-sm font-medium outline-none hover:underline focus-visible:underline",
        props.className,
      )}
    >
      {props.attention.titlePath.join(" › ")}
    </button>
  );
}

function ReplyButton(props: {
  readonly task: ScopedThreadRef;
  readonly onReply: (ref: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const access = useAtomValue(focusAccessAtom(props.task));
  if (!focusQuestionAccess(access)) return null;
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      aria-label={m(FOCUS_COPY.reply)}
      title={m(FOCUS_COPY.reply)}
      onClick={() => props.onReply(props.task)}
    >
      <ReplyIcon />
    </Button>
  );
}

export function FocusGroupCard(props: {
  readonly group: FocusApprovalGroup<FocusApprovalCard>;
  readonly excluded: ReadonlySet<string>;
  readonly onToggle: (key: string, included: boolean) => void;
  readonly busy: boolean;
  readonly errors: ReadonlyMap<string, string>;
  readonly onRun: (targets: ReadonlyArray<FocusBatchTarget>, decision: FocusBatchDecision) => void;
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const { group } = props;
  const title =
    commandGroupTitle(group) ??
    m(group.requestKind === "file-change" ? FOCUS_COPY.fileChange : FOCUS_COPY.fileRead);
  const tasks = new Set(group.entries.map((entry) => entry.attention.task.key)).size;
  const details = distinctDetails(group);
  const included = group.entries.filter(
    (entry) => !props.excluded.has(batchTargetKey(entryTarget(entry))),
  );
  const failures = group.entries.flatMap((entry) => {
    const error = props.errors.get(batchTargetKey(entryTarget(entry)));
    return error === undefined ? [] : [error];
  });
  return (
    <FwaiDecisionCard
      kind="approval"
      aria-label={title}
      title={title}
      titleClassName="font-mono"
      aside={m(focusCount.tasks(tasks))}
      trailing={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-expanded={expanded}
          aria-label={m(expanded ? FOCUS_COPY.hideCommands : FOCUS_COPY.showCommands)}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </Button>
      }
    >
      {expanded ? (
        <FwaiDecisionCardBox>
          <ul className="flex flex-col gap-1.5">
            {group.entries.map((entry) => {
              const key = batchTargetKey(entryTarget(entry));
              return (
                <li key={key} className="flex min-w-0 items-start gap-2">
                  <Checkbox
                    className="mt-0.5"
                    aria-label={entry.attention.titlePath.join(" › ")}
                    checked={!props.excluded.has(key)}
                    onCheckedChange={(checked) => props.onToggle(key, checked === true)}
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <code className="font-mono text-xs break-all">{entry.approval.detail}</code>
                    <TitleButton
                      attention={entry.attention}
                      className="text-xs font-normal text-muted-foreground"
                    />
                  </span>
                </li>
              );
            })}
          </ul>
        </FwaiDecisionCardBox>
      ) : details.length === 1 && details[0] === title ? null : (
        <FwaiDecisionCardBox>
          <ul className="flex flex-col gap-0.5 font-mono text-xs text-muted-foreground">
            {details.slice(0, GROUP_PREVIEW).map((detail) => (
              <li key={detail} className="truncate">
                {detail}
              </li>
            ))}
            {details.length > GROUP_PREVIEW ? (
              <li>{m(focusCount.more(details.length - GROUP_PREVIEW))}</li>
            ) : null}
          </ul>
        </FwaiDecisionCardBox>
      )}
      {failures.length > 0 ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {m(focusCount.failed(failures.length, failures[0]!))}
        </p>
      ) : null}
      <FwaiDecisionCardActions>
        <Button
          size="sm-multiline"
          disabled={props.busy || included.length === 0}
          onClick={() => props.onRun(included.map(entryTarget), "accept")}
        >
          {m(focusCount.allow(included.length))}
        </Button>
        {group.allowsSession ? (
          <FwaiDecisionMoreMenu
            disabled={props.busy || included.length === 0}
            items={[
              {
                key: "acceptForSession",
                label: m(FOCUS_COPY.allowForSession),
                onClick: () => props.onRun(included.map(entryTarget), "acceptForSession"),
              },
            ]}
          />
        ) : null}
      </FwaiDecisionCardActions>
    </FwaiDecisionCard>
  );
}

function FocusApprovalSingle(props: {
  readonly card: FocusApprovalCard;
  readonly actions: FocusActions;
  readonly onReply: (ref: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const { card, actions } = props;
  const { approval } = card;
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canRespond = card.access.canRespond && approval.responseCapability === "live";
  return (
    <FwaiDecisionCard
      kind="approval"
      aria-label={card.attention.titlePath.join(" › ")}
      title={<TitleButton attention={card.attention} />}
      aside={approval.appName}
      trailing={<ReplyButton task={card.attention.task.ref} onReply={props.onReply} />}
    >
      <FwaiDecisionCardBox>
        {approval.pushHooks ? (
          <>
            <p>{m(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
            <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
          </>
        ) : (
          <ApprovalWhat reason={approval.reason} text={approval.detail || approval.requestKind} />
        )}
      </FwaiDecisionCardBox>
      {approval.reason ? (
        <p className="text-muted-foreground">{approvalReasonText(approval.reason, m)}</p>
      ) : null}
      {approval.fullAccessOverride ? (
        <p className="text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
        </p>
      ) : null}
      {canRespond ? (
        <FwaiDecisionCardActions>
          <ComposerPendingApprovalActions
            requestId={approval.requestId}
            isResponding={responding}
            canRespond
            options={approval.options}
            onRespondToApproval={async (requestId, decision) => {
              if (responding) return;
              setResponding(true);
              setError(null);
              const result = await actions.approve(card.ref, requestId, decision);
              setError(failureText(result, m));
              setResponding(false);
              return result;
            }}
          />
        </FwaiDecisionCardActions>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </FwaiDecisionCard>
  );
}

function FocusQuestionCard(props: {
  readonly attention: FocusAttention;
  readonly userInput: ThreadPendingUserInput;
  readonly actions: FocusActions;
  readonly onReply: (ref: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const open = useOpenThread();
  const access = useAtomValue(focusAccessAtom(props.attention.asker));
  const [answering, setAnswering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const question = directChoiceQuestion(props.userInput);
  const first = props.userInput.questions[0];
  const canAnswer = focusQuestionAccess(access);
  const pick = async (optionValue: string) => {
    if (question === null || answering) return;
    const answers = buildPendingUserInputAnswers([question], {
      [question.id]: togglePendingUserInputOptionSelection(question, undefined, optionValue),
    });
    if (answers === null) return;
    setAnswering(true);
    setError(null);
    const result = await props.actions.answer(
      props.attention.asker,
      props.userInput.requestId,
      answers as ProviderUserInputAnswers,
    );
    setError(failureText(result, m));
    setAnswering(false);
  };
  return (
    <FwaiDecisionCard
      kind="question"
      aria-label={props.attention.titlePath.join(" › ")}
      title={m(FWAI_DECISION_COPY.aiQuestion)}
      aside={
        <TitleButton
          attention={props.attention}
          className="text-xs font-normal text-muted-foreground"
        />
      }
      trailing={<ReplyButton task={props.attention.task.ref} onReply={props.onReply} />}
    >
      {first !== undefined ? (
        <FwaiDecisionCardBox>
          <p className="text-sm text-foreground wrap-anywhere select-text">{first.question}</p>
        </FwaiDecisionCardBox>
      ) : null}
      {canAnswer ? (
        <FwaiDecisionCardActions>
          {question !== null ? (
            question.options.map((option) => (
              <Button
                key={option.value ?? option.label}
                size="sm"
                variant="outline"
                disabled={answering}
                title={option.description}
                onClick={() => void pick(option.value ?? option.label)}
              >
                {option.label}
              </Button>
            ))
          ) : (
            <Button size="sm" variant="outline" onClick={() => open(props.attention.asker)}>
              {m(FOCUS_COPY.answer)}
            </Button>
          )}
        </FwaiDecisionCardActions>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </FwaiDecisionCard>
  );
}

/** A card answered in its thread: one line naming why it waits. */
function FocusRowCard(props: {
  readonly attention: FocusAttention;
  readonly onReply: (ref: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const open = useOpenThread();
  const { attention } = props;
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-xl border border-border bg-card ps-3 pe-1.5 text-card-foreground">
      <button
        type="button"
        onClick={() => open(attention.asker)}
        className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-3 text-left text-sm outline-none focus-visible:underline"
      >
        <span className="min-w-0 truncate font-medium">{attention.titlePath.join(" › ")}</span>
        <span className="ms-auto shrink-0 text-xs text-muted-foreground">
          {m(FOCUS_REASON_COPY[attention.reason])}
        </span>
      </button>
      <ReplyButton task={attention.task.ref} onReply={props.onReply} />
    </div>
  );
}

export function FocusDecisionCard(props: {
  readonly decision: Exclude<FocusDecision, { kind: "approvalGroup" }>;
  readonly actions: FocusActions;
  readonly onReply: (ref: ScopedThreadRef) => void;
}) {
  const { decision } = props;
  switch (decision.kind) {
    case "approval":
      return (
        <FocusApprovalSingle card={decision.card} actions={props.actions} onReply={props.onReply} />
      );
    case "question":
      return (
        <FocusQuestionCard
          attention={decision.attention}
          userInput={decision.userInput}
          actions={props.actions}
          onReply={props.onReply}
        />
      );
    default:
      return <FocusRowCard attention={decision.attention} onReply={props.onReply} />;
  }
}
