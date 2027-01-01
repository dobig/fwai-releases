// fwai: what the user wrote themselves, and the jobs it names (which job it is for: `jobMeant.ts`).
// Kept is always all they wrote, never the part the Bot quotes: a "do not" can stand before it.
import {
  type InlineOptionsQuestion,
  inlineOptionsQuestionLine,
} from "@t3tools/shared/fwaiInlineOptionsBlock";

import { cardsOf, type JobDetail, questionsOf } from "./jobModel.ts";

/** A message the user wrote themselves, in the window or a thread of a job. */
export interface UserMessage {
  readonly id: string;
  readonly threadId: string;
  readonly text: string;
  /** It is what the calling run answers. */
  readonly now: boolean;
  readonly at: number;
  /** Of the window's: the turn it was part of. Absent for one written in a job's own thread. */
  readonly turn?: { readonly from: number; readonly to: number };
  /** The text without the lines that answer cards: those were about what the cards asked. */
  readonly own: string;
  /** The jobs whose questions it answered. */
  readonly answers: ReadonlyArray<number>;
  /** Not a message: what they clicked in the list, for this job alone. */
  readonly decides?: number;
}

/** Longer ones are not kept whole, so they are nobody's word. */
export const USER_WORDS_MAX = 8_000;

export const plain = (text: string) => text.replaceAll(/\s+/gu, " ").trim();

/** Whether two lines of a message are a card's answer (`formatInlineOptionsAnswer`), by its words. */
const answersCard = (question: InlineOptionsQuestion, line: string, next: string | undefined) => {
  const asked = inlineOptionsQuestionLine(question);
  const name = asked ?? question.label;
  if (!line.startsWith(name)) return false;
  const rest = line.slice(name.length);
  return asked === null
    ? /^(?:（.+?）)?\s*[:：]\s*\S/u.test(rest)
    : /^(?:（.+）)?$/u.test(rest) && next?.startsWith("→") === true;
};

/** What the user wrote themselves in a message: all of it, or what follows the answers to cards. */
export const ownWords = (text: string, cards: ReadonlyArray<InlineOptionsQuestion>): string => {
  const lines = text.trim().split("\n");
  const blank = lines.findIndex((line) => line.trim() === "");
  const head = (blank === -1 ? lines : lines.slice(0, blank)).map((line) => line.trim());
  const answered = head.some((line, index) =>
    cards.some((card) => answersCard(card, line, head[index + 1])),
  );
  if (!answered) return text.trim();
  return blank === -1
    ? ""
    : lines
        .slice(blank + 1)
        .join("\n")
        .trim();
};

const QUOTE_MIN = 6;
/**
 * Whether `message` repeats what the user wrote, word for word: all of it or a whole sentence. What
 * is too short to be theirs for sure counts only as all they wrote, in quotation marks.
 */
export const repeats = (message: string, own: string): boolean => {
  const text = plain(message);
  const whole = plain(own);
  if (whole === "") return false;
  if ([...whole].length < QUOTE_MIN) {
    return ["“”", '""', "「」", "‘’"].some((marks) =>
      text.includes(`${marks[0]}${whole}${marks[1]}`),
    );
  }
  return (
    text.includes(whole) ||
    own
      .split(/(?<=[。！？!?；;])|(?<=\.)\s|\n+/u)
      .map(plain)
      .some((sentence) => [...sentence].length >= QUOTE_MIN && text.includes(sentence))
  );
};

/** Chinese characters, and words of other scripts for two each. */
const lengthOf = (text: string) =>
  (text.match(/\p{Script=Han}/gu)?.length ?? 0) +
  2 * (text.replaceAll(/\p{Script=Han}/gu, " ").match(/[\p{L}\p{N}]+/gu)?.length ?? 0);
const SAYS_WHAT_MIN = 12;
const ASSENTS = String.raw`可以|好|行|同意|没问题|没事|嗯|对|是的|就这样|就按|按你|照你|都行|随便|不用|确认|批准|ok(?:ay)?\b|yes\b|yep\b|yeah\b|sure\b|fine\b|agreed?\b|approved?\b|go (?:ahead|for)\b|do it\b|no\b`;
const ASSENT = new RegExp(`^(?:${ASSENTS})`, "iu");
const ONLY_ASSENT = new RegExp(String.raw`^(?:${ASSENTS}|[吧的了啊呀哦]|[^\p{L}\p{N}])+$`, "iu");
/** Nothing but a "yes" or a "no". */
export const onlyAssents = (text: string) => ONLY_ASSENT.test(text);
/** It does not say what it is about: only what it answers tells. */
export const isBrief = (text: string) => lengthOf(text) < SAYS_WHAT_MIN || ASSENT.test(plain(text));

/** Chinese has no spaces around it: "把J2放弃". One in a file's name is none. */
const LABEL = /(?<![\w/\\.-])J([1-9]\d{0,8})(?![\w/\\-]|\.\w)/giu;
const nameOf = (text: string) => plain(text.normalize("NFKC")).toLowerCase();
/** Not in the middle of a word; Chinese has no such ends. */
const EDGE = String.raw`(?<![\p{Script=Latin}\p{N}](?=[\p{Script=Latin}\p{N}]))`;
const says = (text: string, name: string) =>
  new RegExp(`${EDGE}${name.replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&")}${EDGE}`, "u").test(text);
/**
 * The jobs `words` speak of: by number, also when no such job is known, or by a name in full that is
 * no other's. Another name of a job counts too, unless some job is called just that.
 */
export const jobsNamedIn = (jobs: ReadonlyArray<JobDetail>, words: string): ReadonlySet<number> => {
  const text = nameOf(words);
  // One unfiled is called by its question, which says nothing of what else belongs to it.
  const names = jobs.flatMap(({ job: { body, id, unfiled } }) =>
    unfiled
      ? []
      : [...new Set([body.name, ...body.aliases].map(nameOf))].map((name, index) => ({
          id,
          name,
          own: index === 0,
        })),
  );
  const said = names.filter(({ name }) => name.length > 1 && says(text, name));
  return new Set([
    ...[...words.normalize("NFKC").matchAll(LABEL)].map(([, id]) => Number(id)),
    ...said
      .filter(
        ({ id, name, own }) =>
          !said.some((other) =>
            other.name === name
              ? other.id !== id && (other.own || !own)
              : // "Checkout page" is not also "Checkout".
                other.name.includes(name),
          ),
      )
      .map(({ id }) => id),
  ]);
};

/** The one job of `jobs` that `words` speak of; null when they name none, another or several. */
export const jobNamedIn = (jobs: ReadonlyArray<JobDetail>, words: string): number | null => {
  const [id, ...others] = jobsNamedIn(jobs, words);
  return id !== undefined && others.length === 0 && jobs.some(({ job }) => job.id === id)
    ? id
    : null;
};

export interface WindowReply {
  readonly messageId: string;
  readonly runId: string | null;
  readonly at: number;
  readonly text: string;
}

export interface WordsAround {
  /** The jobs the message may be about instead. */
  readonly jobs: ReadonlyArray<JobDetail>;
  /** When each job was opened. */
  readonly openedAt: ReadonlyMap<number, number>;
  /** What the Bot wrote in the window lately. */
  readonly replies: ReadonlyArray<WindowReply>;
  /** What the user wrote in the window lately, in turn. */
  readonly users: ReadonlyArray<UserMessage>;
  /** What waits for the user's permission: no question on record. */
  readonly permissions: ReadonlyArray<{ readonly job: number; readonly at: number }>;
  /** Jobs that ended in the last days, which the user may want back. */
  readonly lately: ReadonlyArray<JobDetail>;
}

export const NOTHING_AROUND: WordsAround = {
  jobs: [],
  openedAt: new Map(),
  replies: [],
  users: [],
  permissions: [],
  lately: [],
};

/** The jobs a message can speak of: one that had ended before it was over for the user too. */
export const jobsThen = ({ jobs }: WordsAround, { at }: Pick<UserMessage, "at">) =>
  jobs.filter(({ job }) => job.closedAt === null || job.closedAt >= at);

const letters = (text: string) => text.replaceAll(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
/** Whether `quote` is what the user's message picked on a card of this job. */
export const pickedFor = (detail: JobDetail, message: UserMessage, quote: string): boolean => {
  if (!message.answers.includes(detail.job.id)) return false;
  const lines = message.text.split("\n").map((line) => line.trim());
  const picks = lines.flatMap((line, index) => {
    if (line.startsWith("→")) return [];
    const next = lines[index + 1];
    return [next?.startsWith("→") === true ? `${line} ${next}` : line];
  });
  // Another job's card can be answered in the same message: the record has what this one's was.
  const own = questionsOf(detail).flatMap((item) => {
    const answers = [item.body.answer, ...Object.values(item.body.given ?? {})].flatMap((answer) =>
      answer === undefined || letters(answer) === "" ? [] : [letters(answer)],
    );
    const names = [
      item.body.text,
      item.body.inFull,
      item.body.label,
      ...cardsOf(item).flatMap(({ label, question }) => [label, question]),
    ].flatMap((name) => (name === undefined || letters(name) === "" ? [] : [letters(name)]));
    return picks.filter((pick) => {
      const said = letters(pick);
      return (
        names.some((name) => said.startsWith(name)) &&
        answers.some((answer) => said.includes(answer))
      );
    });
  });
  const words = plain(quote);
  return own.some((pick) => plain(pick).includes(words) || words.includes(plain(pick)));
};

/** What the user's words do to a job that their next words, or its menu, can turn round. */
export type Ending = "dropped" | "parked" | "reopened";

/** A question mark anywhere but within a link. */
const asks = (text: string) =>
  /[?？]/u.test(text.replaceAll(/\bhttps?:\/\/[^\s，。；！？]+/giu, " "));
/**
 * Why the user's message cannot be what drops, parks or takes up this job; null when it can. What it
 * says is the Bot's to judge, since each of these can be turned round. Here it only has to be theirs, whole
 * and of this turn, no question, and not by name about another job.
 */
export const cannotEnd = (
  detail: JobDetail,
  message: UserMessage,
  quote: string,
  around: WordsAround,
  ending: Ending,
): string | null => {
  const { id } = detail.job;
  const { own } = message;
  if (message.decides !== undefined) return message.decides === id ? null : "";
  if (!message.now || plain(quote) === "") return "It is from an earlier message.";
  if (!plain(own).includes(plain(quote))) {
    return pickedFor(detail, message, quote) ? null : "They picked that on a card of another job.";
  }
  if (letters(quote) !== letters(own)) return "It is only a part of what they wrote.";
  if (asks(own)) return "Their message asks something, so it decides nothing.";
  const named = jobsNamedIn(
    [...jobsThen(around, message), ...(ending === "reopened" ? around.lately : []), detail],
    own,
  );
  return named.size === 0 || named.has(id) ? null : "Their message names another job.";
};
