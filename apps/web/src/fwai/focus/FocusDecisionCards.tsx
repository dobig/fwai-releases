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
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  ReplyIcon,
  SquareTerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { ApprovalText } from "../../components/chat/ApprovalText";
import type { MessageResolver } from "../../i18n/messages";
import { ComposerPendingApprovalActions } from "../../components/chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../../components/chat/PushHooksApprovalDetails";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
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

function CardShell(props: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <section
      aria-label={props.label}
      className="rounded-xl border border-border bg-card p-3 text-card-foreground"
    >
      {props.children}
    </section>
  );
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
  const Icon = group.requestKind === "command" ? SquareTerminalIcon : FileTextIcon;
  return (
    <CardShell label={title}>
      <div className="flex min-w-0 items-center gap-2">
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-mono text-sm font-medium">{title}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{m(focusCount.tasks(tasks))}</span>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          className="ms-auto"
          aria-expanded={expanded}
          aria-label={m(expanded ? FOCUS_COPY.hideCommands : FOCUS_COPY.showCommands)}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </Button>
      </div>
      {expanded ? (
        <ul className="mt-2 flex flex-col gap-1.5">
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
      ) : details.length === 1 && details[0] === title ? null : (
        <ul className="mt-2 flex flex-col gap-0.5 ps-6 font-mono text-xs text-muted-foreground">
          {details.slice(0, GROUP_PREVIEW).map((detail) => (
            <li key={detail} className="truncate">
              {detail}
            </li>
          ))}
          {details.length > GROUP_PREVIEW ? (
            <li>{m(focusCount.more(details.length - GROUP_PREVIEW))}</li>
          ) : null}
        </ul>
      )}
      {failures.length > 0 ? (
        <p role="alert" className="mt-2 text-xs text-destructive-foreground">
          {m(focusCount.failed(failures.length, failures[0]!))}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={props.busy || included.length === 0}
          onClick={() => props.onRun(included.map(entryTarget), "accept")}
        >
          {m(focusCount.allow(included.length))}
        </Button>
        {group.allowsSession ? (
          <Button
            size="sm"
            variant="outline"
            disabled={props.busy || included.length === 0}
            onClick={() => props.onRun(included.map(entryTarget), "acceptForSession")}
          >
            {m(FOCUS_COPY.allowForSession)}
          </Button>
        ) : null}
      </div>
    </CardShell>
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
    <CardShell label={card.attention.titlePath.join(" › ")}>
      <div className="flex min-w-0 items-center gap-2">
        <TitleButton attention={card.attention} />
        <span className="ms-auto">
          <ReplyButton task={card.attention.task.ref} onReply={props.onReply} />
        </span>
      </div>
      <div className="mt-2 text-xs">
        {approval.pushHooks ? (
          <>
            <p className="mb-1">{m(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
            <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
          </>
        ) : (
          <ApprovalText text={approval.detail || approval.requestKind} />
        )}
        {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
        {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
        {approval.fullAccessOverride ? (
          <p className="mt-2 text-muted-foreground">
            {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
          </p>
        ) : null}
      </div>
      {canRespond ? (
        <div className="mt-3 flex flex-wrap gap-2">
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
        </div>
      ) : null}
      {error !== null ? (
        <p role="alert" className="mt-2 text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </CardShell>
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
    <CardShell label={props.attention.titlePath.join(" › ")}>
      <div className="flex min-w-0 items-center gap-2">
        <TitleButton attention={props.attention} />
        <span className="ms-auto">
          <ReplyButton task={props.attention.task.ref} onReply={props.onReply} />
        </span>
      </div>
      {first !== undefined ? <p className="mt-1.5 text-sm">{first.question}</p> : null}
      {canAnswer ? (
        <div className="mt-3 flex flex-wrap gap-2">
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
        </div>
      ) : null}
      {error !== null ? (
        <p role="alert" className="mt-2 text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </CardShell>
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
