// fwai: the numbers fwai Bot's jobs and their questions have, which the user is never shown.
//
// How an options block in fwai Bot's window says which of its jobs' questions it asks. Each
// question on record has a number, `i12`; the Bot writes it as the block's `id`, which no client
// ever shows, so older ones draw the card as always.
import { type InlineOptionsQuestion, inlineOptionsQuestionLine } from "./fwaiInlineOptionsBlock.ts";

/** A question on record, or one part of a request that asks several things at once. */
export interface JobQuestionNumber {
  /** `i12`. */
  readonly item: string;
  /** 1 for the first part of `i12`, written `i12.1`; null for all of it. */
  readonly part: number | null;
}

const NUMBERS = /^i[1-9]\d{0,9}(?:\.[1-9]\d?)?(?:[\s,，、+&]+i[1-9]\d{0,9}(?:\.[1-9]\d?)?)*$/iu;

/** The questions a block's `id` names, several when one choice answers them all; else none. */
export function jobQuestionNumbers(id: string): ReadonlyArray<JobQuestionNumber> {
  const text = id.trim();
  if (!NUMBERS.test(text)) return [];
  return text
    .toLowerCase()
    .split(/[\s,，、+&]+/u)
    .map((one) => {
      const [item, part] = one.split(".");
      return { item: item!, part: part === undefined ? null : Number(part) };
    });
}

/** One of a reply's cards, with the jobs it asks for. */
export interface JobCard {
  readonly question: InlineOptionsQuestion;
  readonly jobs: ReadonlyArray<{
    readonly id: number;
    readonly name: string;
    /** The question still takes an answer for this job. */
    readonly open: boolean;
  }>;
}

const lineOf = (question: InlineOptionsQuestion) =>
  inlineOptionsQuestionLine(question) ?? question.label;

/**
 * A reply's cards in its order, each with its job's name in it, for an answer to one of two that
 * read the same. Clients and server both name them here. A card for several jobs has the name of the
 * first it is still open for; of two that read the same for one job, the second has a 2.
 */
export const jobCardsNamed = (
  cards: ReadonlyArray<JobCard>,
): ReadonlyArray<InlineOptionsQuestion> => {
  const uses = new Map<string, number>();
  return cards.map(({ question, jobs }) => {
    const open = jobs.filter((job) => job.open);
    const [first] = [...(open.length > 0 ? open : jobs)].sort((left, right) => left.id - right.id);
    if (first === undefined) return question;
    const job = first.name.replaceAll(/\s+/gu, " ").trim();
    const key = JSON.stringify([lineOf(question), job]);
    const use = (uses.get(key) ?? 0) + 1;
    uses.set(key, use);
    const name = `（${job}${use === 1 ? "" : ` ${use}`}）`;
    return {
      ...question,
      label: `${question.label}${name}`,
      ...(question.question === undefined ? {} : { question: `${question.question}${name}` }),
    };
  });
};

const JOB_NUMBER =
  /(?<=(?:^|[^\w/\\.~-])(?:J[1-9]\d{0,8}\/)*)J([1-9]\d{0,8})(?=(?:\/J[1-9]\d{0,8})*(?![\w/\\-]|\.\w))/gu;
/**
 * `J4` by its name, for the jobs given: any other `J4` may be something else. One in a file's name
 * or a path stays; `J4/J5` on its own is two jobs.
 */
export const withJobNames = (text: string, names: ReadonlyMap<number, string>): string =>
  text.replaceAll(JOB_NUMBER, (number, id: string) => {
    const name = names.get(Number(id));
    return name === undefined ? number : `“${name}”`;
  });
