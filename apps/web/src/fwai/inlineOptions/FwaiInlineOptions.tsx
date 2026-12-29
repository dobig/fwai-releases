// fwai: a reply's ```options blocks as buttons under each question. Picks go out as one
// ordinary user message through the composer's own send, with whatever the composer holds.
import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  answeredInlineQuestionCount,
  everyInlineQuestionHasRecommendation,
  inlineOptionsHasQuestion,
  inlineOptionsHeading,
  inlineOptionsQuestionForFence,
  inlineOptionsSendOnPick,
  inlineOptionsStatus,
  inlineAnswersFromMessage,
  inlineOtherAnswer,
  NO_INLINE_OPTIONS_ANSWERS,
  parseInlineOptionsMessage,
  withPendingInlineOptionsMessages,
  type InlineOptionsAnswers,
  type InlineOptionsPendingMessage,
  type InlineOptionsQuestion,
  type InlineOptionsTimelineMessage,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import {
  makeInlineOptionsStore,
  pendingDraft,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptionsStore";
import { makeInlineOptionsTimelineAtom } from "@t3tools/client-runtime/fwai/inline-options/inlineOptionsTimeline";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import type { Element } from "hast";
import { createContext, useEffect, useId, useRef, type ReactElement, type ReactNode } from "react";

import {
  extractFenceLanguage,
  isClosedCodeFence,
} from "../../components/chat/MarkdownCodeBlock.logic";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { CheckboxMark } from "../../components/ui/checkbox";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";
import { AgentMessageFace } from "../agentFigure/AgentMessageFace";

const fwaiInlineOptionsStore = makeInlineOptionsStore(appAtomRegistry);
const shownTimelineAtom = makeInlineOptionsTimelineAtom(() => environmentThreadDetails);

/** The chat view's optimistic user messages: sent, not yet shown by the server. */
const optimisticMessagesAtom = Atom.family((threadKey: string) =>
  Atom.make<ReadonlyArray<InlineOptionsPendingMessage>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel(`fwai-inline-options-optimistic:${threadKey}`),
  ),
);

const NO_TIMELINE = Atom.make<ReadonlyArray<InlineOptionsTimelineMessage>>([]);
const NO_PICKS = Atom.make(false);

/** The thread's messages as the user sees them, optimistic sends included. */
const timelineAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  if (ref === null) return NO_TIMELINE;
  return Atom.make((get) =>
    withPendingInlineOptionsMessages(
      get(shownTimelineAtom(threadKey)),
      get(optimisticMessagesAtom(threadKey)),
    ),
  ).pipe(Atom.withLabel(`fwai-inline-options-timeline:${threadKey}`));
});

/** A boolean, so the composer re-renders when it flips, not on every streamed row. */
const hasPicksAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  if (ref === null) return NO_PICKS;
  return Atom.make((get) => {
    const draft = get(fwaiInlineOptionsStore.draftAtom(ref));
    return draft !== null && pendingDraft(draft, get(timelineAtom(threadKey))) !== null;
  }).pipe(Atom.withLabel(`fwai-inline-options-has-picks:${threadKey}`));
});

interface InlineOptionsScope {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: string;
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
  readonly answerable: boolean;
  /** What the user message after the reply answered, once there is one. */
  readonly answered: InlineOptionsAnswers;
}

export const Scope = createContext<InlineOptionsScope | null>(null);

/** Wraps an assistant reply so its ```options fences can render as buttons. */
export function InlineOptionsReply(props: {
  readonly row: {
    readonly message: { readonly id: string; readonly streaming?: boolean | undefined };
  };
  readonly threadRef: ScopedThreadRef | null;
  readonly text: string;
  readonly children: ReactNode;
}) {
  const questions = parseInlineOptionsMessage(props.text)?.questions ?? null;
  const threadKey = props.threadRef && questions ? scopedThreadKey(props.threadRef) : null;
  const threadRef = parseRef(threadKey);
  const timeline = useAtomValue(threadKey === null ? NO_TIMELINE : timelineAtom(threadKey));
  const status = threadRef ? inlineOptionsStatus(timeline, props.row.message.id) : null;
  const answerable = status?.kind === "answerable";
  const answer = status?.kind === "readonly" ? status.answer : null;
  const messageId = props.row.message.id;
  const scope =
    threadRef && questions
      ? {
          threadRef,
          messageId,
          questions,
          answerable,
          answered: answer
            ? inlineAnswersFromMessage(questions, answer)
            : NO_INLINE_OPTIONS_ANSWERS,
        }
      : null;
  return (
    <Scope value={scope}>
      <AgentMessageFace threadRef={props.threadRef} />
      {props.children}
    </Scope>
  );
}

function parseRef(threadKey: string | null): ScopedThreadRef | null {
  return threadKey === null ? null : parseScopedThreadKey(threadKey);
}

/** The buttons for one ```options fence, or null to show it as code. */
export function fence(
  scope: InlineOptionsScope | null,
  codeBlock: { readonly className: string | undefined; readonly code: string },
  node: Element | undefined,
  text: string,
  isStreaming: boolean,
): ReactElement | null {
  if (scope === null || extractFenceLanguage(codeBlock.className) !== "options") return null;
  const question = inlineOptionsQuestionForFence(scope.questions, codeBlock.code);
  // Until the fence closes it stays code, so no half-written button shows.
  if (question === null || (isStreaming && !isClosedCodeFence(node, text, codeBlock.code))) {
    return null;
  }
  const speech = {
    "data-speech-start": node?.properties.dataSpeechStart as number | undefined,
    "data-speech-end": node?.properties.dataSpeechEnd as number | undefined,
  };
  return <InlineOptionsQuestionBlock scope={scope} question={question} speech={speech} />;
}

function InlineOptionsQuestionBlock({
  scope,
  question,
  speech,
}: {
  scope: InlineOptionsScope;
  question: InlineOptionsQuestion;
  speech: Record<`data-speech-${"start" | "end"}`, number | undefined>;
}) {
  const gt = useGT();
  const draft = useAtomValue(fwaiInlineOptionsStore.draftAtom(scope.threadRef));
  const sender = useAtomValue(fwaiInlineOptionsStore.senderAtom(scope.threadRef));
  const enabled = scope.answerable && sender !== null && draft?.sending !== true;
  const answers = scope.answerable
    ? fwaiInlineOptionsStore.answersFor(draft, scope.messageId)
    : scope.answered;
  const picked = answers.selections[question.id] ?? [];
  const otherOpen = question.id in answers.custom;
  // An open, empty "Other" is not an answer yet, so a pick it has not replaced stays the only mark.
  const otherChecked =
    inlineOtherAnswer(answers, question.id) !== null || (otherOpen && picked.length === 0);
  const sendOnPick = inlineOptionsSendOnPick(scope.questions);
  const last = scope.questions.at(-1)?.id === question.id;
  const focusOther = useRef(false);
  const otherInputId = useId();
  const headingId = useId();
  const detailId = useId();
  const descriptionId = useId();
  const asks = inlineOptionsHasQuestion(question);
  const otherLabel = gt({ context: "a choice that lets the user type their own answer" })`Other`;

  const pick = (label: string) =>
    fwaiInlineOptionsStore.pick(scope.threadRef, scope.messageId, scope.questions, question, label);
  const toggleOther = () => {
    focusOther.current = !otherOpen;
    fwaiInlineOptionsStore.toggleOther(scope.threadRef, scope.messageId, scope.questions, question);
  };

  return (
    <div className="my-2 min-w-0" data-fwai-inline-options={question.id}>
      {asks ? null : (
        <div
          id={headingId}
          className="mb-1 px-1 text-xs font-medium text-muted-foreground wrap-anywhere"
          {...speech}
        >
          {question.label}
        </div>
      )}
      <div
        role={question.multiple ? "group" : "radiogroup"}
        aria-labelledby={headingId}
        aria-describedby={asks && question.detail !== undefined ? detailId : undefined}
        className="flex flex-col gap-0.5 rounded-lg border border-border/70 p-1"
      >
        {asks ? (
          // Read aloud finds the fence by its markdown range here, and its words only in this
          // text: the options' own words could match an "Other" answer below.
          <div className="flex flex-col gap-0.5 px-2 pt-1.5 pb-1" {...speech}>
            <div
              id={headingId}
              className="text-sm font-semibold whitespace-pre-line text-foreground wrap-anywhere"
            >
              {inlineOptionsHeading(question)}
            </div>
            {question.detail !== undefined ? (
              <>
                {/* Read aloud runs two divs' text together; the newline keeps their words apart. */}
                {"\n"}
                <div
                  id={detailId}
                  className="text-sm whitespace-pre-line text-muted-foreground wrap-anywhere"
                >
                  {question.detail}
                </div>
              </>
            ) : null}
          </div>
        ) : null}
        {question.options.map((option, index) => {
          const checked = picked.includes(option.label);
          const describedBy =
            option.description === undefined ? undefined : `${descriptionId}-${index}`;
          return (
            <button
              key={option.label}
              type="button"
              role={question.multiple ? "checkbox" : "radio"}
              aria-checked={checked}
              aria-describedby={describedBy}
              disabled={!enabled}
              onClick={() => pick(option.label)}
              className={cn(
                "flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-start text-sm outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
                checked ? "text-foreground" : "text-foreground/75",
                enabled ? "cursor-pointer hover:bg-muted/40" : "cursor-default",
                !enabled && !checked && "opacity-60",
              )}
            >
              <span className="pointer-events-none flex h-5 shrink-0 items-center">
                {question.multiple ? (
                  <CheckboxMark checked={checked} variant="contrast" />
                ) : (
                  <RadioMark checked={checked} />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="font-medium wrap-anywhere">{option.label}</span>
                {describedBy !== undefined ? (
                  <span
                    id={describedBy}
                    aria-hidden
                    className="text-xs whitespace-pre-line text-muted-foreground wrap-anywhere"
                  >
                    {option.description}
                  </span>
                ) : null}
              </span>
              {option.recommended ? (
                <Badge variant="secondary" size="sm" className="shrink-0">
                  {gt({ context: "an option the agent suggests" })`Recommended`}
                </Badge>
              ) : null}
            </button>
          );
        })}
        <button
          type="button"
          role={question.multiple ? "checkbox" : "radio"}
          aria-checked={otherChecked}
          aria-controls={otherOpen && scope.answerable ? otherInputId : undefined}
          disabled={!enabled}
          onClick={toggleOther}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-sm outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
            otherChecked ? "text-foreground" : "text-foreground/75",
            enabled ? "cursor-pointer hover:bg-muted/40" : "cursor-default",
            !enabled && !otherChecked && "opacity-60",
          )}
        >
          <span className="pointer-events-none flex h-5 shrink-0 items-center">
            {question.multiple ? (
              <CheckboxMark checked={otherChecked} variant="contrast" />
            ) : (
              <RadioMark checked={otherChecked} />
            )}
          </span>
          <span className="min-w-0 flex-1 font-medium">{otherLabel}</span>
        </button>
        {otherOpen && scope.answerable ? (
          <div className="ps-9 pe-1 pb-1">
            <Textarea
              id={otherInputId}
              ref={(node: HTMLTextAreaElement | null) => {
                if (node === null || !focusOther.current) return;
                focusOther.current = false;
                node.focus();
              }}
              size="sm"
              rows={1}
              aria-label={`${question.label}: ${otherLabel}`}
              placeholder={gt`Your answer`}
              disabled={!enabled}
              value={answers.custom[question.id] ?? ""}
              onChange={(event) =>
                fwaiInlineOptionsStore.setOtherText(
                  scope.threadRef,
                  scope.messageId,
                  scope.questions,
                  question,
                  event.target.value,
                )
              }
            />
          </div>
        ) : null}
        {otherOpen && !scope.answerable ? (
          <div className="ps-9 pe-2 pb-1.5 text-sm text-foreground wrap-anywhere">
            {inlineOtherAnswer(answers, question.id)}
          </div>
        ) : null}
      </div>
      {last && enabled && (!sendOnPick || otherOpen) ? (
        <InlineOptionsSendBar scope={scope} answers={answers} sendOnly={sendOnPick} />
      ) : null}
    </div>
  );
}

function InlineOptionsSendBar({
  scope,
  answers,
  sendOnly,
}: {
  scope: InlineOptionsScope;
  answers: InlineOptionsAnswers;
  /** A lone single choice shows the bar only for its "Other" answer. */
  sendOnly: boolean;
}) {
  const gt = useGT();
  const total = scope.questions.length;
  const answered = answeredInlineQuestionCount(scope.questions, answers);
  return (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
      {!sendOnly && everyInlineQuestionHasRecommendation(scope.questions) ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            fwaiInlineOptionsStore.selectRecommended(
              scope.threadRef,
              scope.messageId,
              scope.questions,
            )
          }
        >
          <T>Select all recommended</T>
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        disabled={answered < total}
        onClick={() => void fwaiInlineOptionsStore.send(scope.threadRef, scope.messageId)}
      >
        {gt`Send (${{ answered }}/${{ total }})`}
      </Button>
    </div>
  );
}

function RadioMark({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}

/** Lets the reply's buttons send through this composer; collaborators without send get none. */
export function useInlineOptionsSender(
  threadRef: ScopedThreadRef | null,
  access: { readonly canSendMessages: boolean },
  send: () => Promise<unknown>,
) {
  const threadKey = threadRef && access.canSendMessages ? scopedThreadKey(threadRef) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this composer's send with the store the reply's buttons read, and removes it when the composer goes
  useEffect(() => {
    const ref = parseRef(threadKey);
    return ref ? fwaiInlineOptionsStore.registerSender(ref, send) : undefined;
  }, [threadKey, send]);
}

/**
 * The view's optimistic messages count as sent, so a reply closes the moment its answer is on
 * screen (uploads included) and opens again if that send fails.
 */
export function useInlineOptionsOptimistic(
  threadRef: ScopedThreadRef | null,
  optimisticMessages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly text: string;
  }>,
) {
  const viewKey = threadRef ? scopedThreadKey(threadRef) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the view's optimistic sends into the atom the reply's status reads, and clears them when the view leaves the thread
  useEffect(() => {
    const ref = parseRef(viewKey);
    if (viewKey === null || ref === null) return undefined;
    const atom = optimisticMessagesAtom(viewKey);
    appAtomRegistry.set(
      atom,
      optimisticMessages.flatMap((message) =>
        message.role === "user" ? [{ messageId: message.id, text: message.text }] : [],
      ),
    );
    // An acknowledged send leaves this list as the server's copy arrives, which closes the reply
    // and frees its picks; a failed one leaves with no copy, and its picks stay for the retry.
    if (appAtomRegistry.get(fwaiInlineOptionsStore.draftAtom(ref)) !== null) {
      fwaiInlineOptionsStore.releaseClosed(ref, appAtomRegistry.get(shownTimelineAtom(viewKey)));
    }
    return () => appAtomRegistry.set(atom, []);
  }, [viewKey, optimisticMessages]);
}

/** Whether the thread's composer would send picks, so its send key is enabled with no text. */
export function useHasPendingInlinePicks(
  target: ScopedThreadRef | string | null,
  enabled: boolean,
): boolean {
  const threadKey =
    enabled && typeof target === "object" && target ? scopedThreadKey(target) : null;
  return useAtomValue(threadKey === null ? NO_PICKS : hasPicksAtom(threadKey));
}

function threadKeyOf(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null | undefined,
): string | null {
  return thread ? scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) : null;
}

/** Whether a send from the thread's composer carries picks. */
export function hasPicks(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null | undefined,
): boolean {
  const threadKey = threadKeyOf(thread);
  return threadKey !== null && appAtomRegistry.get(hasPicksAtom(threadKey));
}

/**
 * The send snapshot with the picks on the thread's newest reply put before the text it sends.
 * Runs after local commands and queued edits, and leaves `draftText`, which a failed send puts
 * back in the composer, as typed: the picks stay selected for the retry.
 */
export function withInlineOptions<Snapshot extends { readonly messageText: string }>(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null | undefined,
  snapshot: Snapshot,
): Snapshot {
  const threadKey = threadKeyOf(thread);
  const ref = parseRef(threadKey);
  if (threadKey === null || ref === null || !appAtomRegistry.get(hasPicksAtom(threadKey))) {
    return snapshot;
  }
  const timeline = appAtomRegistry.get(timelineAtom(threadKey));
  const messageText = fwaiInlineOptionsStore.composeForSend(ref, timeline, snapshot.messageText);
  return { ...snapshot, messageText };
}
