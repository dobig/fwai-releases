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
import { createContext, useEffect, useId, type ReactElement, type ReactNode } from "react";

import {
  extractFenceLanguage,
  isClosedCodeFence,
} from "../../components/chat/MarkdownCodeBlock.logic";
import { Button } from "../../components/ui/button";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";
import { AgentMessageFace } from "../agentFigure/AgentMessageFace";
import { botJobs } from "../botJobs/botJobsState";
import { InlineOptionsChoices } from "./InlineOptionsChoices";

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
const NO_QUESTIONS: ReadonlyArray<InlineOptionsQuestion> = [];

/** The thread's messages as the server shows them; in fwai Bot's window its questions stay open. */
const serverTimelineAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  if (ref === null) return NO_TIMELINE;
  return Atom.make((get) =>
    botJobs.keepQuestions(get, ref, get(shownTimelineAtom(threadKey))),
  ).pipe(Atom.withLabel(`fwai-inline-options-server-timeline:${threadKey}`));
});

/** The thread's messages as the user sees them, optimistic sends included. */
const timelineAtom = Atom.family((threadKey: string) =>
  Atom.make((get) =>
    withPendingInlineOptionsMessages(
      get(serverTimelineAtom(threadKey)),
      get(optimisticMessagesAtom(threadKey)),
    ),
  ).pipe(Atom.withLabel(`fwai-inline-options-timeline:${threadKey}`)),
);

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
  /** Some of them can be sent alone. */
  readonly partly: boolean;
  /** Those that still take an answer. */
  readonly open: ReadonlyArray<InlineOptionsQuestion>;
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
  const answer = status?.kind === "readonly" ? status.answer : null;
  const settled = status?.kind === "answerable" ? status.settled : undefined;
  const messageId = props.row.message.id;
  const scope =
    threadRef && questions
      ? {
          threadRef,
          messageId,
          questions,
          partly: status?.kind === "answerable" && status.partly === true,
          open:
            status?.kind !== "answerable"
              ? NO_QUESTIONS
              : settled === undefined
                ? questions
                : questions.filter(({ id }) => !settled.ids.has(id)),
          answered:
            settled?.answers ??
            (answer ? inlineAnswersFromMessage(questions, answer) : NO_INLINE_OPTIONS_ANSWERS),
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
  const draft = useAtomValue(fwaiInlineOptionsStore.draftAtom(scope.threadRef));
  const sender = useAtomValue(fwaiInlineOptionsStore.senderAtom(scope.threadRef));
  const open = scope.open.includes(question);
  const enabled = open && sender !== null && draft?.sending !== true;
  const answers = open ? fwaiInlineOptionsStore.answersFor(draft, scope.messageId) : scope.answered;
  const otherOpen = question.id in answers.custom;
  const sendOnPick = inlineOptionsSendOnPick(scope.open);
  const last = scope.open.at(-1)?.id === question.id;
  const headingId = useId();
  const detailId = useId();
  const asks = inlineOptionsHasQuestion(question);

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
        <InlineOptionsChoices
          question={question}
          answers={answers}
          enabled={enabled}
          closed={!open}
          onPick={(label) =>
            fwaiInlineOptionsStore.pick(
              scope.threadRef,
              scope.messageId,
              scope.open,
              question,
              label,
            )
          }
          onToggleOther={() =>
            fwaiInlineOptionsStore.toggleOther(
              scope.threadRef,
              scope.messageId,
              scope.open,
              question,
            )
          }
          onOtherText={(text) =>
            fwaiInlineOptionsStore.setOtherText(
              scope.threadRef,
              scope.messageId,
              scope.open,
              question,
              text,
            )
          }
        />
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
  const total = scope.open.length;
  const answered = answeredInlineQuestionCount(scope.open, answers);
  return (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
      {!sendOnly && everyInlineQuestionHasRecommendation(scope.open) ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            fwaiInlineOptionsStore.selectRecommended(scope.threadRef, scope.messageId, scope.open)
          }
        >
          <T>Select all recommended</T>
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        disabled={answered < (scope.partly ? 1 : total)}
        onClick={() => void fwaiInlineOptionsStore.send(scope.threadRef, scope.messageId)}
      >
        {gt`Send (${{ answered }}/${{ total }})`}
      </Button>
    </div>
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
      fwaiInlineOptionsStore.releaseClosed(ref, appAtomRegistry.get(serverTimelineAtom(viewKey)));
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
