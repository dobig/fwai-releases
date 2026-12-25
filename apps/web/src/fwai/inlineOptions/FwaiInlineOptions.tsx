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
  inlineOptionsQuestionForFence,
  inlineOptionsSendOnPick,
  inlineOptionsStatus,
  inlineOptionsTimelineMessages,
  inlineSelectionsFromMessage,
  parseInlineOptionsMessage,
  recommendedInlineSelections,
  withPendingInlineOptionsMessages,
  type InlineOptionsPendingMessage,
  type InlineOptionsQuestion,
  type InlineOptionsSelections,
  type InlineOptionsTimelineMessage,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import {
  makeInlineOptionsStore,
  pendingDraft,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptionsStore";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import type { Element } from "hast";
import { createContext, useEffect, type ReactElement, type ReactNode } from "react";

import {
  extractFenceLanguage,
  isClosedCodeFence,
} from "../../components/chat/MarkdownCodeBlock.logic";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { CheckboxMark } from "../../components/ui/checkbox";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";

const fwaiInlineOptionsStore = makeInlineOptionsStore(appAtomRegistry);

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
      inlineOptionsTimelineMessages(get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref))),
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
  /** What the user message after the reply picked, once there is one. */
  readonly answered: InlineOptionsSelections;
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
          answered: answer ? inlineSelectionsFromMessage(questions, answer) : {},
        }
      : null;
  return <Scope value={scope}>{props.children}</Scope>;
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
  return <InlineOptionsQuestionBlock scope={scope} question={question} />;
}

function InlineOptionsQuestionBlock({
  scope,
  question,
}: {
  scope: InlineOptionsScope;
  question: InlineOptionsQuestion;
}) {
  const gt = useGT();
  const draft = useAtomValue(fwaiInlineOptionsStore.draftAtom(scope.threadRef));
  const sender = useAtomValue(fwaiInlineOptionsStore.senderAtom(scope.threadRef));
  const enabled = scope.answerable && sender !== null && draft?.sending !== true;
  const selections = scope.answerable
    ? fwaiInlineOptionsStore.selectionsFor(draft, scope.messageId)
    : scope.answered;
  const picked = selections[question.id] ?? [];
  const sendOnPick = inlineOptionsSendOnPick(scope.questions);
  const last = scope.questions.at(-1)?.id === question.id;

  const pick = (label: string) =>
    fwaiInlineOptionsStore.pick(scope.threadRef, scope.messageId, scope.questions, question, label);

  return (
    <div className="my-2 min-w-0" data-fwai-inline-options={question.id}>
      <div
        role={question.multiple ? "group" : "radiogroup"}
        aria-label={question.label}
        className="flex flex-col gap-0.5 rounded-lg border border-border/70 p-1"
      >
        {question.options.map((option) => {
          const checked = picked.includes(option.label);
          return (
            <button
              key={option.label}
              type="button"
              role={question.multiple ? "checkbox" : "radio"}
              aria-checked={checked}
              disabled={!enabled}
              onClick={() => pick(option.label)}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-sm outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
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
              <span className="min-w-0 flex-1 font-medium wrap-anywhere">{option.label}</span>
              {option.recommended ? (
                <Badge variant="secondary" size="sm" className="shrink-0">
                  {gt({ context: "an option the agent suggests" })`Recommended`}
                </Badge>
              ) : null}
            </button>
          );
        })}
      </div>
      {last && !sendOnPick && enabled ? (
        <InlineOptionsSendBar scope={scope} selections={selections} />
      ) : null}
    </div>
  );
}

function InlineOptionsSendBar({
  scope,
  selections,
}: {
  scope: InlineOptionsScope;
  selections: InlineOptionsSelections;
}) {
  const gt = useGT();
  const total = scope.questions.length;
  const answered = answeredInlineQuestionCount(scope.questions, selections);
  return (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
      {everyInlineQuestionHasRecommendation(scope.questions) ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            fwaiInlineOptionsStore.setSelections(
              scope.threadRef,
              scope.messageId,
              scope.questions,
              recommendedInlineSelections(scope.questions),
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
    const shown = appAtomRegistry.get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref));
    fwaiInlineOptionsStore.releaseClosed(ref, inlineOptionsTimelineMessages(shown));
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
