// fwai: choices a reply offers in ```options blocks. The reply's own Markdown is the only
// record: what the user picked is read back from the user message that follows it, so there is no
// table, RPC or contract field. Web and mobile render the buttons; this module holds the rules.

import {
  inlineOptionsQuestionLine,
  parseInlineOptionsBlock,
  type InlineOptionsQuestion,
} from "@t3tools/shared/fwaiInlineOptionsBlock";
import { parseMarkdownWithMath } from "@t3tools/shared/markdownMath";

export {
  inlineOptionsHasQuestion,
  inlineOptionsHeading,
  inlineOptionsQuestionLine,
  parseInlineOptionsBlock,
  type InlineOption,
  type InlineOptionsQuestion,
} from "@t3tools/shared/fwaiInlineOptionsBlock";

/** Question id → the labels of the options picked for it. */
export type InlineOptionsSelections = Readonly<Record<string, ReadonlyArray<string>>>;

/** Question id → the text typed under the client's own "Other" row; a key means its input is open. */
export type InlineOptionsCustomAnswers = Readonly<Record<string, string>>;

/** A question is answered by picked options or by its "Other" text, never both. */
export interface InlineOptionsAnswers {
  readonly selections: InlineOptionsSelections;
  readonly custom: InlineOptionsCustomAnswers;
}

const NO_INLINE_OPTIONS_SELECTIONS: InlineOptionsSelections = {};
export const NO_INLINE_OPTIONS_ANSWERS: InlineOptionsAnswers = {
  selections: NO_INLINE_OPTIONS_SELECTIONS,
  custom: {},
};

const FENCE_OPEN = /^( *)(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/u;

/** Each closed ```options fence in `markdown`, de-indented; fences inside other fences are code. */
function optionsFenceBodies(markdown: string): ReadonlyArray<string> {
  const bodies: string[] = [];
  let open: { readonly marker: string; readonly indent: number; readonly options: boolean } | null =
    null;
  let body: string[] = [];
  for (const line of markdown.split("\n")) {
    if (open === null) {
      const match = FENCE_OPEN.exec(line);
      if (!match) continue;
      open = {
        marker: match[2]!,
        indent: match[1]!.length,
        options: match[3]!.toLowerCase() === "options",
      };
      body = [];
      continue;
    }
    const trimmed = line.trim();
    if (
      trimmed.length >= open.marker.length &&
      trimmed === open.marker[0]!.repeat(trimmed.length)
    ) {
      if (open.options) bodies.push(body.join("\n"));
      open = null;
      continue;
    }
    if (open.options) {
      const indent = /^ */u.exec(line)![0].length;
      body.push(line.slice(Math.min(indent, open.indent)));
    }
  }
  return bodies;
}

export interface InlineOptionsMessage {
  /** In the order the reply asks them. */
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
}

const parsedMessages = new Map<string, InlineOptionsMessage | null>();
const internedMessages = new Map<string, InlineOptionsMessage>();
const PARSED_MESSAGE_CACHE_LIMIT = 64;

function remember<V>(cache: Map<string, V>, key: string, value: V): V {
  if (cache.size >= PARSED_MESSAGE_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}

/**
 * The questions a reply asks with ```options blocks, or null when it asks none. A block with an
 * `id` another block also uses is left out, so it shows as ordinary code. While a reply streams,
 * each new text with the same questions returns the same object.
 */
export function parseInlineOptionsMessage(markdown: string): InlineOptionsMessage | null {
  if (!markdown.includes("options")) return null;
  const cached = parsedMessages.get(markdown);
  if (cached !== undefined) return cached;
  const questions = optionsFenceBodies(markdown).flatMap((body) => {
    const question = parseInlineOptionsBlock(body);
    return question ? [question] : [];
  });
  const counts = new Map<string, number>();
  for (const question of questions) counts.set(question.id, (counts.get(question.id) ?? 0) + 1);
  const unique = questions.filter((question) => counts.get(question.id) === 1);
  if (unique.length === 0) return remember(parsedMessages, markdown, null);
  const key = JSON.stringify(unique);
  const message =
    internedMessages.get(key) ?? remember(internedMessages, key, { questions: unique });
  return remember(parsedMessages, markdown, message);
}

/** The reply's question a fence body renders, or null when the fence shows as code. */
export function inlineOptionsQuestionForFence(
  questions: ReadonlyArray<InlineOptionsQuestion>,
  code: string,
): InlineOptionsQuestion | null {
  const fence = parseInlineOptionsBlock(code);
  if (fence === null) return null;
  const question = questions.find((candidate) => candidate.id === fence.id);
  return question && sameQuestion(question, fence) ? question : null;
}

type MarkdownNode =
  | ReturnType<typeof parseMarkdownWithMath>
  | ReturnType<typeof parseMarkdownWithMath>["children"][number];

const FENCE_CLOSE = /^(?:`{3,}|~{3,})\s*$/u;

/**
 * Each closed ```options code block in `markdown` that a native view can show as a card: one not
 * in a list item, which it lays out as text, and with the language written exactly so.
 */
function optionsBlockSlots(markdown: string) {
  const slots: Array<{ readonly code: string; readonly start: number; readonly end: number }> = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "listItem") return;
    if (node.type === "code") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (node.lang !== "options" || start === undefined || end === undefined) return;
      const source = markdown.slice(start, end);
      const last = source.slice(source.lastIndexOf("\n") + 1).replace(/^[\s>]*/u, "");
      if (source.includes("\n") && FENCE_CLOSE.test(last))
        slots.push({ code: node.value, start, end });
      return;
    }
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(parseMarkdownWithMath(markdown));
  return slots;
}

/**
 * `markdown` with each ```options block the reply shows as a card turned to spaces, keeping every
 * offset and line break. A native view reports no text for a card, so read aloud places none of
 * the card's words and they cannot take the matches of the reply's text around it.
 */
export function blankInlineOptionsCards(markdown: string): string {
  const questions = parseInlineOptionsMessage(markdown)?.questions;
  if (!questions) return markdown;
  let blanked = "";
  let at = 0;
  for (const slot of optionsBlockSlots(markdown)) {
    if (inlineOptionsQuestionForFence(questions, slot.code) === null) continue;
    // One space per UTF-16 unit, so an emoji keeps its two.
    blanked +=
      markdown.slice(at, slot.start) + markdown.slice(slot.start, slot.end).replace(/[^\n]/g, " ");
    at = slot.end;
  }
  return blanked + markdown.slice(at);
}

function sameQuestion(left: InlineOptionsQuestion, right: InlineOptionsQuestion): boolean {
  return (
    left.label === right.label &&
    left.question === right.question &&
    left.detail === right.detail &&
    left.multiple === right.multiple &&
    left.options.length === right.options.length &&
    left.options.every(
      (option, index) =>
        option.label === right.options[index]!.label &&
        option.recommended === right.options[index]!.recommended &&
        option.description === right.options[index]!.description,
    )
  );
}

export function toggleInlineOption(
  question: InlineOptionsQuestion,
  selections: InlineOptionsSelections,
  optionLabel: string,
): InlineOptionsSelections {
  const current = selections[question.id] ?? [];
  const picked = current.includes(optionLabel);
  const next = question.multiple
    ? picked
      ? current.filter((label) => label !== optionLabel)
      : question.options
          .map((option) => option.label)
          .filter((label) => label === optionLabel || current.includes(label))
    : picked
      ? []
      : [optionLabel];
  const { [question.id]: _previous, ...rest } = selections;
  return next.length === 0 ? rest : { ...rest, [question.id]: next };
}

function withoutKey<V>(record: Readonly<Record<string, V>>, key: string): Record<string, V> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

/** A click on one of the reply's options; it clears the question's "Other" text. */
export function pickInlineOption(
  question: InlineOptionsQuestion,
  answers: InlineOptionsAnswers,
  optionLabel: string,
): InlineOptionsAnswers {
  return {
    selections: toggleInlineOption(question, answers.selections, optionLabel),
    custom: withoutKey(answers.custom, question.id),
  };
}

/** Opens the question's "Other" input, or closes it and drops its text. */
export function toggleInlineOther(
  question: InlineOptionsQuestion,
  answers: InlineOptionsAnswers,
): InlineOptionsAnswers {
  return question.id in answers.custom
    ? { ...answers, custom: withoutKey(answers.custom, question.id) }
    : { ...answers, custom: { ...answers.custom, [question.id]: "" } };
}

/** Text typed under "Other"; once it holds more than blanks, the question's picks go. */
export function setInlineOtherText(
  question: InlineOptionsQuestion,
  answers: InlineOptionsAnswers,
  text: string,
): InlineOptionsAnswers {
  return {
    selections:
      text.trim().length > 0 ? withoutKey(answers.selections, question.id) : answers.selections,
    custom: { ...answers.custom, [question.id]: text },
  };
}

/** The question's "Other" answer as it is sent: trimmed, one line, or null when blank. */
export function inlineOtherAnswer(
  answers: InlineOptionsAnswers,
  questionId: string,
): string | null {
  const text = answers.custom[questionId]?.replace(/\s+/gu, " ").trim() ?? "";
  return text.length > 0 ? text : null;
}

function inlineQuestionAnswered(answers: InlineOptionsAnswers, questionId: string): boolean {
  return (
    (answers.selections[questionId]?.length ?? 0) > 0 ||
    inlineOtherAnswer(answers, questionId) !== null
  );
}

/** Whether every question has a recommended option, so "select all recommended" can answer all. */
export function everyInlineQuestionHasRecommendation(
  questions: ReadonlyArray<InlineOptionsQuestion>,
): boolean {
  return questions.every((question) => question.options.some((option) => option.recommended));
}

/** Every question set to its recommended options, with no "Other" text left. */
export function recommendedInlineAnswers(
  questions: ReadonlyArray<InlineOptionsQuestion>,
): InlineOptionsAnswers {
  return { selections: recommendedInlineSelections(questions), custom: {} };
}

export function recommendedInlineSelections(
  questions: ReadonlyArray<InlineOptionsQuestion>,
): InlineOptionsSelections {
  return Object.fromEntries(
    questions.flatMap((question) => {
      const recommended = question.options.filter((option) => option.recommended);
      return recommended.length === 0
        ? []
        : [
            [
              question.id,
              (question.multiple ? recommended : recommended.slice(0, 1)).map((o) => o.label),
            ],
          ];
    }),
  );
}

export function answeredInlineQuestionCount(
  questions: ReadonlyArray<InlineOptionsQuestion>,
  answers: InlineOptionsAnswers,
): number {
  return questions.filter((question) => inlineQuestionAnswered(answers, question.id)).length;
}

/** A lone single-choice question sends on click; anything else waits for "Send". */
export function inlineOptionsSendOnPick(questions: ReadonlyArray<InlineOptionsQuestion>): boolean {
  return questions.length === 1 && !questions[0]!.multiple;
}

/** Starts the line under a question that holds its answer. */
const ANSWER_MARK = "→";
const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

/**
 * `Storage: Local`, one line per answered question, in the reply's order. An "Other" answer takes
 * the place of the labels: `Storage: <text>`. The question's id stays out: the user never sees it.
 * A question with its own text is named by it instead, on a line of its own: `Where?` then
 * `→ Local`.
 */
export function formatInlineOptionsAnswer(
  questions: ReadonlyArray<InlineOptionsQuestion>,
  answers: InlineOptionsAnswers,
): string {
  return questions
    .flatMap((question) => {
      const other = inlineOtherAnswer(answers, question.id);
      const picked =
        other !== null
          ? [other]
          : question.options
              .map((option) => option.label)
              .filter((label) => answers.selections[question.id]?.includes(label));
      if (picked.length === 0) return [];
      const asked = inlineOptionsQuestionLine(question);
      const cjk = CJK.test(asked ?? question.label) || picked.some((label) => CJK.test(label));
      const answer = picked.join(cjk ? "、" : ", ");
      return asked === null
        ? [`${question.label}${cjk ? "：" : ": "}${answer}`]
        : [asked, `${ANSWER_MARK} ${answer}`];
    })
    .join("\n");
}

/** The answer lines first, a blank line, then what the user typed in the composer. */
export function composeInlineOptionsMessage(answer: string, typed: string): string {
  const supplement = typed.trim();
  if (answer.length === 0) return typed;
  return supplement.length === 0 ? answer : `${answer}\n\n${supplement}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const ANSWER_SEPARATOR = /^\s*(?:、|，|,)\s*/u;

/**
 * The labels `answer` lists, left to right, or null when any part of it is not one of them. Labels
 * may hold commas themselves, so each step takes the longest label that ends at a separator or at
 * the end, not whatever lies between commas.
 */
function knownLabelsIn(
  answer: string,
  labels: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  const longestFirst = [...labels].sort((left, right) => right.length - left.length);
  const found: string[] = [];
  let rest = answer;
  while (rest.length > 0) {
    const label = longestFirst.find(
      (candidate) =>
        rest.startsWith(candidate) &&
        (rest.length === candidate.length || ANSWER_SEPARATOR.test(rest.slice(candidate.length))),
    );
    if (label === undefined) return null;
    found.push(label);
    rest = rest.slice(label.length).replace(ANSWER_SEPARATOR, "");
  }
  return found;
}

const LABEL_SEPARATOR = /^\s*[:：]\s*(.+)$/u;

/** The answer after `label` and a colon on `line`, or null when the line is not about it. */
function answerAfterLabel(line: string, label: string): string | null {
  if (!line.startsWith(label)) return null;
  return LABEL_SEPARATOR.exec(line.slice(label.length))?.[1]?.trim() || null;
}

/**
 * What a user message answered, read from the lines `formatInlineOptionsAnswer` writes. A line
 * that is not wholly the question's options is its "Other" text; one that is reads as the options.
 * Messages sent before the id left them start each line with `<id>. `. A question with its own
 * text is read from that text's line and the `→` line under it.
 */
export function inlineAnswersFromMessage(
  questions: ReadonlyArray<InlineOptionsQuestion>,
  text: string,
): InlineOptionsAnswers {
  const lines = text.split("\n").map((line) => line.trim());
  const selections: Record<string, ReadonlyArray<string>> = {};
  const custom: Record<string, string> = {};
  const read = (question: InlineOptionsQuestion, answer: string) => {
    const labels = question.options.map((option) => option.label);
    const picked = question.multiple
      ? knownLabelsIn(answer, labels)
      : labels.includes(answer)
        ? [answer]
        : null;
    if (picked === null || picked.length === 0) custom[question.id] = answer;
    else selections[question.id] = labels.filter((l) => picked.includes(l));
  };
  // The answer lines come before the first blank line. Questions that share a name, by their
  // text or their label, take its lines in turn, and none when the count shows a gap.
  const blank = lines.findIndex((line) => line.length === 0);
  const answerLines = blank === -1 ? lines : lines.slice(0, blank);
  const taken = new Set<number>();
  const byText = new Map<string, InlineOptionsQuestion[]>();
  for (const question of questions) {
    const line = inlineOptionsQuestionLine(question);
    if (line !== null) byText.set(line, [...(byText.get(line) ?? []), question]);
  }
  for (const [line, sharing] of byText) {
    const found = answerLines.flatMap((candidate, index) => {
      const next = answerLines[index + 1];
      if (candidate !== line || next === undefined || !next.startsWith(ANSWER_MARK)) return [];
      taken.add(index).add(index + 1);
      const answer = next.slice(ANSWER_MARK.length).trim();
      return answer ? [answer] : [];
    });
    if (found.length === sharing.length)
      sharing.forEach((question, i) => read(question, found[i]!));
  }
  const unread: InlineOptionsQuestion[] = [];
  for (const question of questions) {
    if (inlineOptionsQuestionLine(question) !== null) continue;
    const legacy = new RegExp(`^${escapeRegExp(question.id)}[.．、]\\s*`, "u");
    const answer = lines
      .map((line) => {
        const id = legacy.exec(line);
        return id ? answerAfterLabel(line.slice(id[0].length), question.label) : null;
      })
      .find(Boolean);
    if (answer) read(question, answer);
    else unread.push(question);
  }
  const longestFirst = [...new Set(unread.map((question) => question.label))].sort(
    (left, right) => right.length - left.length,
  );
  const answersByLabel = new Map<string, string[]>();
  for (const [index, line] of answerLines.entries()) {
    if (taken.has(index)) continue;
    for (const label of longestFirst) {
      const answer = answerAfterLabel(line, label);
      if (answer === null) continue;
      answersByLabel.set(label, [...(answersByLabel.get(label) ?? []), answer]);
      break;
    }
  }
  for (const [label, answers] of answersByLabel) {
    const asked = unread.filter((question) => question.label === label);
    if (answers.length === asked.length)
      asked.forEach((question, i) => read(question, answers[i]!));
  }
  return { selections, custom };
}

export interface InlineOptionsTimelineMessage {
  readonly role: "user" | "assistant";
  readonly messageId: string;
  readonly streaming: boolean;
  /** Read for user messages only. */
  readonly text?: string | undefined;
  /** A user message the user wrote: not a scheduled task's, another thread's or a link's. */
  readonly own?: boolean | undefined;
  /** A finished reply that asks at least one valid question. */
  readonly asks?: boolean | undefined;
}

export type InlineOptionsStatus =
  | { readonly kind: "answerable" }
  /** `answer` is the user's own message that closed the reply, which shows what was picked. */
  | { readonly kind: "readonly"; readonly answer: string | null };

const READ_ONLY: InlineOptionsStatus = { kind: "readonly", answer: null };
const ANSWERABLE: InlineOptionsStatus = { kind: "answerable" };

/**
 * A finished reply takes answers until, after it, the user writes a message of their own, which
 * is its answer, or a later finished reply asks questions of its own, which leave it unanswered.
 * Notifications, automatic messages and replies that ask nothing pass over it.
 */
export function inlineOptionsStatus(
  messages: ReadonlyArray<InlineOptionsTimelineMessage>,
  messageId: string,
): InlineOptionsStatus {
  const index = messages.findIndex(
    (message) => message.role === "assistant" && message.messageId === messageId,
  );
  if (index === -1) return READ_ONLY;
  for (const message of messages.slice(index + 1)) {
    if (message.role === "user" && message.own === true) {
      return { kind: "readonly", answer: message.text ?? null };
    }
    if (message.role === "assistant" && message.asks === true) return READ_ONLY;
  }
  return messages[index]!.streaming ? READ_ONLY : ANSWERABLE;
}

/** A user message this client has sent that the thread does not show yet (optimistic or queued). */
export interface InlineOptionsPendingMessage {
  readonly messageId: string;
  readonly text: string;
}

/**
 * The timeline with the client's not-yet-shown user messages after it. They are newer than
 * anything the thread shows, so a reply they follow is already answered, and reads its picks
 * from them.
 */
export function withPendingInlineOptionsMessages(
  timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
  pending: ReadonlyArray<InlineOptionsPendingMessage>,
): ReadonlyArray<InlineOptionsTimelineMessage> {
  const unseen = pending.filter(
    (message) => !timeline.some((shown) => shown.messageId === message.messageId),
  );
  return unseen.length === 0
    ? timeline
    : [
        ...timeline,
        ...unseen.map((message) => ({
          role: "user" as const,
          messageId: message.messageId,
          streaming: false,
          text: message.text,
          own: true,
        })),
      ];
}

interface MessageSource {
  readonly createdBy?: string;
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: unknown;
  readonly idleCompaction?: string | undefined;
}

interface TurnItemLike {
  readonly item: MessageSource & {
    readonly type: string;
    readonly messageId?: string;
    readonly streaming?: boolean;
    readonly text?: string;
  };
}

/**
 * The server's `isUsersOwnMessage`, for the fields a user message turn item carries too. A
 * `/compact` the client sends by itself before the user's message is not the user's either.
 */
export function isUsersOwnInlineOptionsMessage(item: MessageSource): boolean {
  return (
    item.createdBy === "user" &&
    item.scheduledTaskId === undefined &&
    item.senderThreadId === undefined &&
    item.linkedSender === undefined &&
    item.idleCompaction === undefined
  );
}

const replyAsks = new WeakMap<object, boolean>();

/** Read once per finished reply item; a streaming one, or one without its text, asks nothing. */
function asksQuestions(item: TurnItemLike["item"]): boolean {
  if (item.streaming === true || item.text === undefined) return false;
  let asks = replyAsks.get(item);
  if (asks === undefined) {
    asks = parseInlineOptionsMessage(item.text) !== null;
    replyAsks.set(item, asks);
  }
  return asks;
}

/**
 * The thread's user and assistant messages, in timeline order, from its visible turn items. A
 * reply asks questions only when its row still holds its text, as the full rows do.
 */
export function inlineOptionsTimelineMessages(
  rows: ReadonlyArray<TurnItemLike>,
): ReadonlyArray<InlineOptionsTimelineMessage> {
  return rows.flatMap(({ item }): ReadonlyArray<InlineOptionsTimelineMessage> => {
    if (item.messageId === undefined) return [];
    if (item.type === "user_message") {
      return [
        {
          role: "user",
          messageId: item.messageId,
          streaming: item.streaming === true,
          text: item.text,
          own: isUsersOwnInlineOptionsMessage(item),
        },
      ];
    }
    if (item.type !== "assistant_message") return [];
    return [
      {
        role: "assistant",
        messageId: item.messageId,
        streaming: item.streaming === true,
        asks: asksQuestions(item),
      },
    ];
  });
}

/** Whether two timelines say the same, so a holder can keep the one it has. */
export function sameInlineOptionsTimeline(
  left: ReadonlyArray<InlineOptionsTimelineMessage>,
  right: ReadonlyArray<InlineOptionsTimelineMessage>,
): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((message, index) => {
        const other = right[index]!;
        return (
          message.role === other.role &&
          message.messageId === other.messageId &&
          message.streaming === other.streaming &&
          message.text === other.text &&
          message.own === other.own &&
          message.asks === other.asks
        );
      }))
  );
}
