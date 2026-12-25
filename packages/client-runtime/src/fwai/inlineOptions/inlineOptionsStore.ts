// fwai: the picks a user is making on a reply's ```options blocks, and the composer send that
// carries them. Picks live in memory only: once sent, the user message is the record.
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { scopedThreadKey } from "../../environment/scoped.ts";
import {
  answeredInlineQuestionCount,
  composeInlineOptionsMessage,
  formatInlineOptionsAnswer,
  inlineOptionsSendOnPick,
  inlineOptionsStatus,
  NO_INLINE_OPTIONS_SELECTIONS,
  toggleInlineOption,
  type InlineOptionsQuestion,
  type InlineOptionsSelections,
  type InlineOptionsTimelineMessage,
} from "./inlineOptions.ts";

export interface InlineOptionsDraft {
  readonly messageId: string;
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
  readonly selections: InlineOptionsSelections;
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

  const setSelections = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
    selections: InlineOptionsSelections,
  ) => {
    const sending = draftFor(ref, messageId)?.sending ?? false;
    registry.set(draftAtom(scopedThreadKey(ref)), { messageId, questions, selections, sending });
  };

  /** Toggles one option against the stored picks, not a rendered copy that may be a click behind. */
  const toggle = (
    ref: ScopedThreadRef,
    messageId: string,
    questions: ReadonlyArray<InlineOptionsQuestion>,
    question: InlineOptionsQuestion,
    optionLabel: string,
  ): InlineOptionsSelections => {
    const current = draftFor(ref, messageId)?.selections ?? NO_INLINE_OPTIONS_SELECTIONS;
    const next = toggleInlineOption(question, current, optionLabel);
    setSelections(ref, messageId, questions, next);
    return next;
  };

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
    setSelections(ref, messageId, questions, { [question.id]: [optionLabel] });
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
      formatInlineOptionsAnswer(draft.questions, draft.selections),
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
    selectionsFor: (draft: InlineOptionsDraft | null, messageId: string) =>
      draft?.messageId === messageId ? draft.selections : NO_INLINE_OPTIONS_SELECTIONS,
    setSelections,
    toggle,
    pick,
    send,
    hasPicks,
    composeForSend,
    releaseClosed,
    registerSender,
  };
}

export type InlineOptionsStore = ReturnType<typeof makeInlineOptionsStore>;

/** `draft` when it holds picks on a reply that still takes answers. */
export function pendingDraft(
  draft: InlineOptionsDraft | null,
  timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
): InlineOptionsDraft | null {
  return draft !== null &&
    answeredInlineQuestionCount(draft.questions, draft.selections) > 0 &&
    inlineOptionsStatus(timeline, draft.messageId).kind === "answerable"
    ? draft
    : null;
}
