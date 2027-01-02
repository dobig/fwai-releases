// fwai: the picks a user is making on a reply's ```options blocks, and the composer send that
// carries them. Picks live in memory only: once sent, the user message is the record.
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { scopedThreadKey } from "../../environment/scoped.ts";
import {
  answeredInlineQuestionCount,
  composeInlineOptionsMessage,
  inlineOptionsAnswerFor,
  inlineOptionsSendOnPick,
  inlineOptionsStatus,
  NO_INLINE_OPTIONS_ANSWERS,
  pickInlineOption,
  recommendedInlineAnswers,
  setInlineOtherText,
  toggleInlineOther,
  type InlineOptionsAnswers,
  type InlineOptionsQuestion,
  type InlineOptionsTimelineMessage,
} from "./inlineOptions.ts";

export interface InlineOptionsDraft {
  readonly messageId: string;
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
  readonly answers: InlineOptionsAnswers;
  readonly sending: boolean;
}

/** The thread's composer send; its draft text and attachments go with the picks. */
export type InlineOptionsSender = () => Promise<unknown>;

export function makeInlineOptionsStore(registry: AtomRegistry.AtomRegistry) {
  const draftAtom = Atom.family((threadKey: string) =>
    Atom.make<InlineOptionsDraft | null>(null).pipe(
      Atom.keepAlive,
      Atom.withLabel(`fwai-inline-options:${threadKey}`),
    ),
  );
  const senderAtom = Atom.family((threadKey: string) =>
    Atom.make<InlineOptionsSender | null>(null).pipe(
      Atom.keepAlive,
      Atom.withLabel(`fwai-inline-options-sender:${threadKey}`),
    ),
  );

  const draftFor = (ref: ScopedThreadRef, messageId: string): InlineOptionsDraft | null => {
    const draft = registry.get(draftAtom(scopedThreadKey(ref)));
    return draft?.messageId === messageId ? draft : null;
  };

  const setAnswers = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
    answers: InlineOptionsAnswers,
  ) => {
    const sending = draftFor(ref, messageId)?.sending ?? false;
    registry.set(draftAtom(scopedThreadKey(ref)), { messageId, questions, answers, sending });
  };

  /** Applies `change` to the stored answers, not a rendered copy that may be a keystroke behind. */
  const update = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
    change: (answers: InlineOptionsAnswers) => InlineOptionsAnswers,
  ): InlineOptionsAnswers => {
    const next = change(draftFor(ref, messageId)?.answers ?? NO_INLINE_OPTIONS_ANSWERS);
    setAnswers(ref, messageId, questions, next);
    return next;
  };

  const toggle = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
    question: InlineOptionsQuestion,
    optionLabel: string,
  ): InlineOptionsAnswers =>
    update(ref, messageId, questions, (answers) =>
      pickInlineOption(question, answers, optionLabel),
    );

  /** A click on "Other": it only opens or closes the input, so it never sends by itself. */
  const toggleOther = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
    question: InlineOptionsQuestion,
  ): InlineOptionsAnswers =>
    update(ref, messageId, questions, (answers) => toggleInlineOther(question, answers));

  const setOtherText = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
    question: InlineOptionsQuestion,
    text: string,
  ): InlineOptionsAnswers =>
    update(ref, messageId, questions, (answers) => setInlineOtherText(question, answers, text));

  const selectRecommended = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
  ) => setAnswers(ref, messageId, questions, recommendedInlineAnswers(questions));

  /**
   * Sends the picks through the composer; they stay selected if the send fails. The composer's
   * send reports its own failures, so this only says whether it went out.
   */
  const send = async (ref: ScopedThreadRef, messageId: string): Promise<boolean> => {
    const key = scopedThreadKey(ref);
    const sender = registry.get(senderAtom(key));
    const draft = draftFor(ref, messageId);
    if (sender === null || draft === null || draft.sending) return false;
    registry.set(draftAtom(key), { ...draft, sending: true });
    try {
      await sender();
      return true;
    } catch {
      return false;
    } finally {
      const after = draftFor(ref, messageId);
      if (after) registry.set(draftAtom(key), { ...after, sending: false });
    }
  };

  /**
   * A click on an option. A lone single-choice question sends on every click, the picked option
   * too, so after a send that did not go out the same click tries again instead of unpicking.
   */
  const pick = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
    question: InlineOptionsQuestion,
    optionLabel: string,
  ): void => {
    if (!inlineOptionsSendOnPick(questions)) {
      toggle(ref, messageId, questions, question, optionLabel);
      return;
    }
    setAnswers(ref, messageId, questions, {
      selections: { [question.id]: [optionLabel] },
      custom: {},
    });
    void send(ref, messageId);
  };

  /** Whether a composer send would carry picks: at least one, on a reply that takes answers. */
  const hasPicks = (
    ref: ScopedThreadRef,
    timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
  ): boolean => pendingDraft(registry.get(draftAtom(scopedThreadKey(ref))), timeline) !== null;

  /**
   * The text a composer send carries: the picks on the newest reply, a blank line, then `typed`.
   * Picks on a reply that is no longer answerable are dropped.
   */
  const composeForSend = (
    ref: ScopedThreadRef,
    timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
    typed: string,
  ): string => {
    const draft = pendingDraft(registry.get(draftAtom(scopedThreadKey(ref))), timeline);
    if (draft === null) return typed;
    return composeInlineOptionsMessage(
      inlineOptionsAnswerFor(timeline, draft.messageId, draft.questions, draft.answers),
      typed,
    );
  };

  /** Forgets picks whose reply no longer takes answers, once the message carrying them is sent. */
  const releaseClosed = (
    ref: ScopedThreadRef,
    timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
  ): void => {
    const atom = draftAtom(scopedThreadKey(ref));
    const draft = registry.get(atom);
    if (draft !== null && inlineOptionsStatus(timeline, draft.messageId).kind !== "answerable") {
      registry.set(atom, null);
    }
  };

  const registerSender = (ref: ScopedThreadRef, sender: InlineOptionsSender) => {
    const atom = senderAtom(scopedThreadKey(ref));
    registry.set(atom, sender);
    return () => {
      if (registry.get(atom) === sender) registry.set(atom, null);
    };
  };

  return {
    draftAtom: (ref: ScopedThreadRef) => draftAtom(scopedThreadKey(ref)),
    senderAtom: (ref: ScopedThreadRef) => senderAtom(scopedThreadKey(ref)),
    answersFor: (draft: InlineOptionsDraft | null, messageId: string) =>
      draft?.messageId === messageId ? draft.answers : NO_INLINE_OPTIONS_ANSWERS,
    setAnswers,
    toggle,
    toggleOther,
    setOtherText,
    selectRecommended,
    pick,
    send,
    hasPicks,
    composeForSend,
    releaseClosed,
    registerSender,
  };
}

export type InlineOptionsStore = ReturnType<typeof makeInlineOptionsStore>;

/** The picks of `draft` still to be sent: on a reply that takes answers, for its open questions. */
export function pendingDraft(
  draft: InlineOptionsDraft | null,
  timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
): InlineOptionsDraft | null {
  if (draft === null) return null;
  const status = inlineOptionsStatus(timeline, draft.messageId);
  if (status.kind !== "answerable") return null;
  const { settled } = status;
  const questions =
    settled === undefined
      ? draft.questions
      : draft.questions.filter(({ id }) => !settled.ids.has(id));
  if (answeredInlineQuestionCount(questions, draft.answers) === 0) return null;
  return questions === draft.questions ? draft : { ...draft, questions };
}
