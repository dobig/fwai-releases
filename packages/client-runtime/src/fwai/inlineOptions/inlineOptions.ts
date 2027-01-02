// fwai: choices a reply offers in ```options blocks. The reply's own Markdown is the only
// record: what the user picked is read back from the user message that follows it, so there is no
// table, RPC or contract field. Web and mobile render the buttons; this module holds the rules.

import {
  inlineOptionsQuestionLine,
  parseInlineOptionsBlock,
  type InlineOptionsQuestion,
} from "@t3tools/shared/fwaiInlineOptionsBlock";
import {
  formatInlineOptionsAnswer,
  inlineAnswersFromMessage,
  inlineOtherAnswer,
  namedInlineAnswers,
  rememberParsed,
  parseInlineOptionsMessage,
  type InlineOptionsAnswers,
  type InlineOptionsSelections,
} from "@t3tools/shared/fwaiInlineOptionsMessage";
import { jobCardsNamed, jobQuestionNumbers } from "@t3tools/shared/fwaiJobCards";
import { parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import type { Code, List, ListItem, Nodes } from "mdast";

export {
  inlineOptionsHasQuestion,
  inlineOptionsHeading,
  inlineOptionsQuestionLine,
  parseInlineOptionsBlock,
  type InlineOption,
  type InlineOptionsQuestion,
} from "@t3tools/shared/fwaiInlineOptionsBlock";
export {
  formatInlineOptionsAnswer,
  inlineAnswersFromMessage,
  inlineOtherAnswer,
  parseInlineOptionsMessage,
  type InlineOptionsAnswers,
  type InlineOptionsMessage,
  type InlineOptionsSelections,
} from "@t3tools/shared/fwaiInlineOptionsMessage";

const NO_INLINE_OPTIONS_SELECTIONS: InlineOptionsSelections = {};
export const NO_INLINE_OPTIONS_ANSWERS: InlineOptionsAnswers = {
  selections: NO_INLINE_OPTIONS_SELECTIONS,
  custom: {},
};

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

const FENCE_CLOSE = /^(?:`{3,}|~{3,})\s*$/u;
const QUOTE_MARKER = /^ {0,3}> ?/u;
const LIST_MARKER = /^ *(?:[-+*]|\d{1,9}[.)])/u;
/** An ```options fence on a list marker's line or indented as a list item's content is. */
const LISTED_OPTIONS_FENCE =
  /^[ \t>]*?(?:(?:[-+*]|\d{1,9}[.)])[ \t]+|[ \t]{2,})(?:`{3,}|~{3,})[ \t]*options/mu;

interface OptionsCardBlock {
  readonly question: InlineOptionsQuestion;
  readonly node: Code;
  readonly start: number;
  readonly end: number;
  /** The quotes around the block, or around the outermost list it is in. */
  readonly quotes: number;
  /** The lists it is in, outermost first, each with the item holding it; none for a card in place. */
  readonly lists: ReadonlyArray<{ readonly list: List; readonly item: ListItem }>;
  /** What follows the outermost list in its quote or the document. */
  readonly next: Nodes | undefined;
}

/**
 * Each closed ```options block in `markdown`, its language written exactly so, that asks one of
 * `questions` where a native view can show it as a card: in the document or a quote, which the
 * view replaces in place, or in list items it can be moved out of. The view lays a list out as
 * text, so nothing inside one is replaced, and a quote in a list item keeps its blocks.
 */
function optionsCardBlocks(
  markdown: string,
  questions: ReadonlyArray<InlineOptionsQuestion>,
): ReadonlyArray<OptionsCardBlock> {
  const blocks: OptionsCardBlock[] = [];
  if (questions.length === 0 || !markdown.includes("options")) return blocks;
  const visit = (
    node: Nodes,
    quotes: number,
    lists: OptionsCardBlock["lists"],
    next: Nodes | undefined,
  ) => {
    if (node.type === "code") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (node.lang !== "options" || start === undefined || end === undefined) return;
      const source = markdown.slice(start, end);
      const last = source.slice(source.lastIndexOf("\n") + 1).replace(/^[\s>]*/u, "");
      if (!source.includes("\n") || !FENCE_CLOSE.test(last)) return;
      // A fence on its list marker's line cannot leave the item.
      const before = markdown.slice(markdown.lastIndexOf("\n", start - 1) + 1, start);
      if (lists.length > 0 && !/^[ >]*$/u.test(before)) return;
      const question = inlineOptionsQuestionForFence(questions, node.value);
      if (question) blocks.push({ question, node, start, end, quotes, lists, next });
      return;
    }
    if (node.type === "root" || (node.type === "blockquote" && lists.length === 0)) {
      const inner = node.type === "blockquote" ? quotes + 1 : quotes;
      node.children.forEach((child, index) => visit(child, inner, lists, node.children[index + 1]));
      return;
    }
    if (node.type === "list") {
      for (const item of node.children) {
        for (const child of item.children)
          visit(child, quotes, [...lists, { list: node, item }], next);
      }
    }
  };
  visit(parseMarkdownWithMath(markdown), 0, [], undefined);
  return blocks;
}

/**
 * `markdown` with `block` moved to where its outermost list sits, then the rest of each item and
 * list it was in, unindented so nothing turns into code; later items keep their numbers, and a
 * list that would join the one before it takes another marker. Null when that cannot be done.
 */
function moveOutOfLists(markdown: string, block: OptionsCardBlock): string | null {
  const lines = markdown.split("\n");
  const unquoted = (index: number) => {
    let prefix = "";
    let rest = lines[index] ?? "";
    for (let depth = 0; depth < block.quotes; depth++) {
      const marker = QUOTE_MARKER.exec(rest);
      if (!marker) break;
      prefix += marker[0];
      rest = rest.slice(marker[0].length);
    }
    return { prefix, rest };
  };
  const indent = (index: number) => /^ */u.exec(unquoted(index).rest)![0].length;
  const startLine = (node: Nodes) => node.position!.start.line - 1;
  const endLine = (node: Nodes) => node.position!.end.line - 1;

  type Part = Nodes | ReadonlyArray<ListItem>;
  const parts: Array<{ from: number; to: number; cols: number; blocks: ReadonlyArray<Part> }> = [
    {
      from: startLine(block.node),
      to: endLine(block.node),
      cols: indent(startLine(block.node)),
      blocks: [],
    },
  ];
  for (let depth = block.lists.length - 1; depth >= 0; depth--) {
    const { list, item } = block.lists[depth]!;
    const holder = depth === block.lists.length - 1 ? block.node : block.lists[depth + 1]!.list;
    const rest = item.children.slice(item.children.indexOf(holder) + 1);
    if (rest.length > 0) {
      const first = item.children[0]!;
      parts.push({
        from: startLine(rest[0]!),
        to: endLine(item),
        cols: first.position!.start.column - 1 - unquoted(startLine(first)).prefix.length,
        blocks: rest.map((child) => (child.type === "list" ? child.children : child)),
      });
    }
    const later = list.children.slice(list.children.indexOf(item) + 1);
    if (later.length > 0) {
      // A list that starts again counts from its first number: `1.` on every item would restart.
      if (list.ordered) {
        const number = (list.start ?? 1) + list.children.indexOf(later[0]!);
        const { prefix, rest } = unquoted(startLine(later[0]!));
        lines[startLine(later[0]!)] = prefix + rest.replace(/\d{1,9}/u, String(number));
      }
      parts.push({
        from: startLine(later[0]!),
        to: endLine(list),
        // The outermost list stays where it is, so what follows it does not join its last item.
        cols: depth === 0 ? 0 : indent(startLine(later[0]!)),
        blocks: [later],
      });
    }
  }

  const markerOf = (item: ListItem) => {
    const marker = LIST_MARKER.exec(unquoted(startLine(item)).rest)?.[0];
    return marker?.at(-1);
  };
  const setMarker = (item: ListItem, marker: string) => {
    const { prefix, rest } = unquoted(startLine(item));
    const at = LIST_MARKER.exec(rest)![0].length - 1;
    lines[startLine(item)] = `${prefix}${rest.slice(0, at)}${marker}${rest.slice(at + 1)}`;
  };
  const following = block.next?.type === "list" ? markerOf(block.next.children[0]!) : undefined;
  const sequence = parts.flatMap((part) => part.blocks);
  let previous: string | undefined;
  for (const [index, entry] of sequence.entries()) {
    if (!Array.isArray(entry)) {
      previous = undefined;
      continue;
    }
    const items = entry as ReadonlyArray<ListItem>;
    const current = markerOf(items[0]!);
    if (current === undefined) return null;
    const last = index === sequence.length - 1;
    let marker: string | undefined = current;
    if (current === previous || (last && current === following)) {
      marker = (".)".includes(current) ? [".", ")"] : ["-", "*", "+"]).find(
        (choice) => choice !== previous && !(last && choice === following),
      );
      if (marker === undefined) return null;
      for (const item of items) setMarker(item, marker);
    }
    previous = marker;
  }

  const moved: string[] = [];
  for (const [index, part] of parts.entries()) {
    if (index > 0) moved.push(Array.from({ length: block.quotes }, () => ">").join(" "));
    for (let at = part.from; at <= part.to; at++) {
      const { prefix, rest } = unquoted(at);
      const spaces = /^ */u.exec(rest)![0].length;
      if (rest[spaces] === "\t") return null;
      moved.push(prefix + rest.slice(Math.min(spaces, part.cols)));
    }
  }
  const after = lines.slice(endLine(block.lists[0]!.list) + 1);
  // A line right after the list, such as `---`, could otherwise turn a moved paragraph into a heading.
  if (after.length > 0 && !/^[ >]*$/u.test(after[0]!)) {
    moved.push(Array.from({ length: block.quotes }, () => ">").join(" "));
  }
  return [...lines.slice(0, parts[0]!.from), ...moved, ...after].join("\n");
}

interface NativeInlineOptionsLayout {
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
  /** The markdown the native view draws. */
  readonly markdown: string;
  /** The ids of the questions it shows as cards. */
  readonly cards: ReadonlySet<string>;
  /** `questions` without those it leaves as code; the same array when it shows them all. */
  readonly shown: ReadonlyArray<InlineOptionsQuestion>;
  /** The card blocks in the markdown it was given. */
  readonly blocks: ReadonlyArray<OptionsCardBlock>;
}

const nativeLayouts = new Map<string, NativeInlineOptionsLayout>();

function nativeInlineOptionsLayout(
  markdown: string,
  questions: ReadonlyArray<InlineOptionsQuestion>,
): NativeInlineOptionsLayout {
  const cached = nativeLayouts.get(markdown);
  // The reply asks with all its questions and its views with those shown: the same layout.
  if (cached?.questions === questions || cached?.shown === questions) return cached!;
  const original = optionsCardBlocks(markdown, questions);
  let current = markdown;
  let blocks = original;
  const stuck = new Set<string>();
  for (;;) {
    const target = blocks.find((block) => block.lists.length > 0 && !stuck.has(block.question.id));
    if (target === undefined) break;
    const moved = moveOutOfLists(current, target);
    const after = moved === null ? [] : optionsCardBlocks(moved, questions);
    // Moving one block must leave it in place and take no other card away.
    if (
      moved === null ||
      after.length < blocks.length ||
      !after.some((block) => block.question.id === target.question.id && block.lists.length === 0)
    ) {
      stuck.add(target.question.id);
      continue;
    }
    current = moved;
    blocks = after;
  }
  const cards = new Set(
    blocks.filter((block) => block.lists.length === 0).map((block) => block.question.id),
  );
  const shown = questions.filter((question) => cards.has(question.id));
  return rememberParsed(nativeLayouts, markdown, {
    questions,
    markdown: current,
    cards,
    shown: shown.length === questions.length ? questions : shown,
    blocks: original,
  });
}

/**
 * The markdown a native view draws for a reply asking `questions`: each ```options block it can
 * show as a card moved out of the list items it is in, where the view could not replace it. Only
 * for drawing: copies, read aloud and what is sent keep the reply's own text.
 */
export function inlineOptionsNativeMarkdown(
  markdown: string,
  questions: ReadonlyArray<InlineOptionsQuestion>,
): string {
  if (questions.length === 0 || !LISTED_OPTIONS_FENCE.test(markdown)) return markdown;
  return nativeInlineOptionsLayout(markdown, questions).markdown;
}

/**
 * The reply's questions a native view shows as cards. One it would leave as code cannot be
 * answered there, so it is not counted, and the rest still send.
 */
export function inlineOptionsNativeQuestions(
  markdown: string,
  questions: ReadonlyArray<InlineOptionsQuestion>,
): ReadonlyArray<InlineOptionsQuestion> {
  return nativeInlineOptionsLayout(markdown, questions).shown;
}

/**
 * `markdown` with each ```options block a native view shows as a card turned to spaces, keeping
 * every offset and line break. The view reports no text for a card, so read aloud places none of
 * the card's words and they cannot take the matches of the reply's text around it.
 */
export function blankInlineOptionsCards(markdown: string): string {
  const questions = parseInlineOptionsMessage(markdown)?.questions;
  if (!questions) return markdown;
  const { cards, blocks } = nativeInlineOptionsLayout(markdown, questions);
  let blanked = "";
  let at = 0;
  for (const block of blocks) {
    if (!cards.has(block.question.id)) continue;
    // One space per UTF-16 unit, so an emoji keeps its two.
    blanked +=
      markdown.slice(at, block.start) +
      markdown.slice(block.start, block.end).replace(/[^\n]/g, " ");
    at = block.end;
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

/** The answer lines first, a blank line, then what the user typed in the composer. */
export function composeInlineOptionsMessage(answer: string, typed: string): string {
  const supplement = typed.trim();
  if (answer.length === 0) return typed;
  return supplement.length === 0 ? answer : `${answer}\n\n${supplement}`;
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
  /** What it asks, when `asks`. */
  readonly questions?: ReadonlyArray<InlineOptionsQuestion> | undefined;
  /**
   * Set where questions stay open until they are answered (fwai Bot's window, `jobQuestions.ts`):
   * what is on record of this reply's, none when nothing is yet.
   */
  readonly keptOpen?: ReadonlyArray<KeptOpenQuestion> | undefined;
  /** An answer that is on record: what it closed is known, so its words close nothing. */
  readonly recorded?: boolean | undefined;
}

export interface KeptOpenQuestion {
  /** The question's `id` in its reply; there once for each job the block asks for. */
  readonly question: string;
  /** The job it belongs to. */
  readonly job?: { readonly id: number; readonly name: string } | undefined;
  readonly status: "open" | "answered" | "dropped";
  readonly answer?: string | undefined;
}

export type InlineOptionsStatus =
  /** `settled`: the questions of its that nobody answers again, with the answers they got. */
  | {
      readonly kind: "answerable";
      /** Some of its questions can be sent alone: the others stay open. */
      readonly partly?: true;
      readonly settled?: {
        readonly ids: ReadonlySet<string>;
        readonly answers: InlineOptionsAnswers;
      };
    }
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
  const { keptOpen, questions = [] } = messages[index]!;
  if (keptOpen !== undefined && !messages[index]!.streaming) {
    return keptOpenStatus(
      questions,
      keptOpen,
      messages.slice(index + 1),
      answersByReply(messages).get(messageId) ?? NO_INLINE_OPTIONS_ANSWERS,
    );
  }
  for (const message of messages.slice(index + 1)) {
    if (message.role === "user" && message.own === true) {
      return { kind: "readonly", answer: message.text ?? null };
    }
    if (message.role === "assistant" && message.asks === true) return READ_ONLY;
  }
  return messages[index]!.streaming ? READ_ONLY : ANSWERABLE;
}

/** The reply's questions as an answer names them, with their jobs. */
const namedQuestions = ({
  questions = [],
  keptOpen = [],
}: InlineOptionsTimelineMessage): ReadonlyArray<InlineOptionsQuestion> =>
  jobCardsNamed(
    questions.map((question) => ({
      question,
      jobs: keptOpen.flatMap(({ question: id, job, status }) =>
        id === question.id && job !== undefined ? [{ ...job, open: status === "open" }] : [],
      ),
    })),
  );
const isAnswered = ({ selections, custom }: InlineOptionsAnswers, id: string) =>
  selections[id] !== undefined || custom[id] !== undefined;

const givenAnswers = new WeakMap<
  ReadonlyArray<InlineOptionsTimelineMessage>,
  ReadonlyMap<string, InlineOptionsAnswers>
>();

/**
 * What the user's messages answered of each reply that asked. A message answers one reply: the one
 * it names by its job, else the latest its lines fit that was still open, as the server reads it.
 */
function answersByReply(
  messages: ReadonlyArray<InlineOptionsTimelineMessage>,
): ReadonlyMap<string, InlineOptionsAnswers> {
  const known = givenAnswers.get(messages);
  if (known !== undefined) return known;
  const given = new Map<string, InlineOptionsAnswers>();
  const asking: Array<InlineOptionsTimelineMessage> = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      if (message.questions !== undefined) asking.unshift(message);
      continue;
    }
    if (message.own !== true || message.recorded === true || message.text === undefined) continue;
    const { text } = message;
    // The first that fits takes it.
    [true, false].some((byName) =>
      asking.some((reply) => {
        const { messageId, questions = [] } = reply;
        const before = given.get(messageId) ?? NO_INLINE_OPTIONS_ANSWERS;
        const asked = questions.filter((question) => !isAnswered(before, question.id));
        if (asked.length === 0) return false;
        const names = byName ? namedQuestions(reply) : [];
        const { selections, custom } = byName
          ? namedInlineAnswers(
              asked.map((question) => ({
                question,
                named: names.find(({ id }) => id === question.id) ?? question,
              })),
              text,
            )
          : inlineAnswersFromMessage(asked, text);
        if (Object.keys(selections).length + Object.keys(custom).length === 0) return false;
        given.set(messageId, {
          selections: { ...before.selections, ...selections },
          custom: { ...before.custom, ...custom },
        });
        return true;
      }),
    );
  }
  givenAnswers.set(messages, given);
  return given;
}

/**
 * The questions as an answer names them: with their job, where another card still open in the
 * window reads the same and the words alone would answer that one.
 */
function namedForAnswer(
  messages: ReadonlyArray<InlineOptionsTimelineMessage>,
  messageId: string,
  questions: ReadonlyArray<InlineOptionsQuestion>,
): ReadonlyArray<InlineOptionsQuestion> {
  const reply = messages.find((message) => message.messageId === messageId);
  if (reply?.keptOpen === undefined) return questions;
  const open = messages.flatMap((message) =>
    (message.questions ?? []).flatMap((question) =>
      message.keptOpen?.some(({ question: id, status }) => id === question.id && status === "open")
        ? [{ messageId: message.messageId, question }]
        : [],
    ),
  );
  const names = namedQuestions(reply);
  return questions.map((question) =>
    open.some(
      (other) =>
        (other.messageId !== messageId || other.question.id !== question.id) &&
        lineOf(other.question) === lineOf(question),
    )
      ? (names.find(({ id }) => id === question.id) ?? question)
      : question,
  );
}
const lineOf = (question: InlineOptionsQuestion) =>
  inlineOptionsQuestionLine(question) ?? question.label;

/** The answer's lines, for a reply of `messages`. */
export const inlineOptionsAnswerFor = (
  messages: ReadonlyArray<InlineOptionsTimelineMessage>,
  messageId: string,
  questions: ReadonlyArray<InlineOptionsQuestion>,
  answers: InlineOptionsAnswers,
): string => formatInlineOptionsAnswer(namedForAnswer(messages, messageId, questions), answers);

/**
 * A reply whose questions stay open: each takes an answer until a message of the user's gives one
 * or the record says it is settled, wherever that was done. One a later reply asks again is
 * answered there; the others of its card stay open.
 */
function keptOpenStatus(
  questions: ReadonlyArray<InlineOptionsQuestion>,
  record: ReadonlyArray<KeptOpenQuestion>,
  later: ReadonlyArray<InlineOptionsTimelineMessage>,
  given: InlineOptionsAnswers,
): InlineOptionsStatus {
  const selections = { ...given.selections };
  const custom = { ...given.custom };
  const settled = new Set(
    questions.flatMap(({ id }) => {
      const again = later.some((message) =>
        message.questions?.some((other) =>
          asksTheSame(
            questions.find((one) => one.id === id)!,
            other,
          ),
        ),
      );
      return again || isAnswered(given, id) ? [id] : [];
    }),
  );
  for (const { id } of questions) {
    const held = record.filter(({ question }) => question === id);
    // For several jobs it is asked until the last of them has its answer.
    if (held.length === 0 || held.some(({ status }) => status === "open")) continue;
    settled.add(id);
    const answer = held.find((one) => one.answer !== undefined)?.answer;
    if (answer !== undefined && !isAnswered({ selections, custom }, id)) custom[id] = answer;
  }
  if (settled.size === 0) return { kind: "answerable", partly: true };
  const text = formatInlineOptionsAnswer(questions, { selections, custom });
  if (questions.every(({ id }) => settled.has(id))) {
    return { kind: "readonly", answer: text === "" ? null : text };
  }
  // Read back from its own words, so an answer from the record shows as the option it names.
  const answers = inlineAnswersFromMessage(questions, text);
  return { kind: "answerable", partly: true, settled: { ids: settled, answers } };
}

const numbersOf = (question: InlineOptionsQuestion) =>
  jobQuestionNumbers(question.id).map(({ item, part }) => `${item}.${part}`);
/** By their numbers where both have one, else by their words. */
const asksTheSame = (left: InlineOptionsQuestion, right: InlineOptionsQuestion) => {
  const [mine, theirs] = [numbersOf(left), numbersOf(right)];
  if (mine.length > 0 && theirs.length > 0) return mine.every((one) => theirs.includes(one));
  return sameWords(left, right);
};
const sameWords = (left: InlineOptionsQuestion, right: InlineOptionsQuestion) =>
  lineOf(left) === lineOf(right) &&
  left.options.length === right.options.length &&
  left.options.every((option, index) => option.label === right.options[index]!.label);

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
        questions: asksQuestions(item)
          ? parseInlineOptionsMessage(item.text ?? "")?.questions
          : undefined,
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
          message.asks === other.asks &&
          message.questions === other.questions
        );
      }))
  );
}
