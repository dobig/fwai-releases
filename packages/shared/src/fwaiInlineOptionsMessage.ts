// fwai: the questions a reply asks in ```options blocks, and what the user's next message answered.
// Shared by the clients, which draw the cards, and the server, which files both under fwai Bot's jobs.
import {
  inlineOptionsQuestionLine,
  parseInlineOptionsBlock,
  type InlineOptionsQuestion,
} from "./fwaiInlineOptionsBlock.ts";

/** Question id → the labels of the options picked for it. */
export type InlineOptionsSelections = Readonly<Record<string, ReadonlyArray<string>>>;

/** Question id → the text typed under the client's own "Other" row; a key means its input is open. */
export type InlineOptionsCustomAnswers = Readonly<Record<string, string>>;

/** A question is answered by picked options or by its "Other" text, never both. */
export interface InlineOptionsAnswers {
  readonly selections: InlineOptionsSelections;
  readonly custom: InlineOptionsCustomAnswers;
}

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

export function rememberParsed<V>(cache: Map<string, V>, key: string, value: V): V {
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
  if (unique.length === 0) return rememberParsed(parsedMessages, markdown, null);
  const key = JSON.stringify(unique);
  const message =
    internedMessages.get(key) ?? rememberParsed(internedMessages, key, { questions: unique });
  return rememberParsed(parsedMessages, markdown, message);
}

/** Starts the line under a question that holds its answer. */
const INLINE_ANSWER_MARK = "→";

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

/**
 * An option that begins with its question's label again, "Mat: Mat: try again", without it. A label
 * that was given its job's name in brackets (`jobCardsNamed`) is the same label.
 */
function withoutName({ label, options }: InlineOptionsQuestion, option: string): string {
  const short = answerAfterLabel(option, label.replace(/（[^（）]*）$/u, ""));
  return short === null || options.some((other) => other.label === short) ? option : short;
}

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
    // Each as it is, or as its answer line has it.
    const written = new Map(labels.map((label) => [withoutName(question, label), label]));
    for (const label of labels) written.set(label, label);
    const found = question.multiple
      ? knownLabelsIn(answer, [...written.keys()])
      : written.has(answer)
        ? [answer]
        : null;
    const picked = found?.map((label) => written.get(label)!) ?? null;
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
      if (candidate !== line || next === undefined || !next.startsWith(INLINE_ANSWER_MARK))
        return [];
      taken.add(index).add(index + 1);
      const answer = next.slice(INLINE_ANSWER_MARK.length).trim();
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

/** `text` without the answer lines of `questions`; what follows the first blank line stays. */
function withoutAnswerLines(questions: ReadonlyArray<InlineOptionsQuestion>, text: string): string {
  const lines = text.split("\n");
  const blank = lines.findIndex((line) => line.trim() === "");
  const end = blank === -1 ? lines.length : blank;
  const taken = new Set<number>();
  for (const question of questions) {
    const asked = inlineOptionsQuestionLine(question);
    lines.slice(0, end).forEach((raw, index) => {
      const line = raw.trim();
      if (asked === null) {
        if (answerAfterLabel(line, question.label) !== null) taken.add(index);
      } else if (line === asked && lines[index + 1]?.trim().startsWith(INLINE_ANSWER_MARK)) {
        taken.add(index).add(index + 1);
      }
    });
  }
  return lines.filter((_, index) => !taken.has(index)).join("\n");
}

/**
 * What a message answers of cards of which it names some with their job (`jobCardsNamed`) and the
 * others as they are, as clients write it where only some read like another card. Nothing when it
 * names none of them.
 */
export function namedInlineAnswers(
  cards: ReadonlyArray<{
    readonly question: InlineOptionsQuestion;
    readonly named: InlineOptionsQuestion;
  }>,
  text: string,
): InlineOptionsAnswers {
  const first = inlineAnswersFromMessage(
    cards.flatMap(({ question, named }) => (named === question ? [] : [named])),
    text,
  );
  const isGiven = (id: string) =>
    first.selections[id] !== undefined || first.custom[id] !== undefined;
  const given = cards.filter(({ question }) => isGiven(question.id));
  if (given.length === 0) return first;
  const rest = inlineAnswersFromMessage(
    cards.flatMap(({ question }) => (isGiven(question.id) ? [] : [question])),
    withoutAnswerLines(
      given.map(({ named }) => named),
      text,
    ),
  );
  return {
    selections: { ...rest.selections, ...first.selections },
    custom: { ...rest.custom, ...first.custom },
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
              .filter((label) => answers.selections[question.id]?.includes(label))
              .map((label) =>
                inlineOptionsQuestionLine(question) === null ? withoutName(question, label) : label,
              );
      if (picked.length === 0) return [];
      const asked = inlineOptionsQuestionLine(question);
      const cjk = CJK.test(asked ?? question.label) || picked.some((label) => CJK.test(label));
      const answer = picked.join(cjk ? "、" : ", ");
      return asked === null
        ? [`${question.label}${cjk ? "：" : ": "}${answer}`]
        : [asked, `${INLINE_ANSWER_MARK} ${answer}`];
    })
    .join("\n");
}
