// fwai: the questions a reply of the Bot's window asks in options blocks, filed under jobs, and the
// user's messages that answer them. A question stays open until it is answered: the user talking
// about something else answers nothing. A block says by its number which question it is; what it
// says in words is only read where the number is missing.
import type { FwaiJobConsent } from "@t3tools/contracts";
import {
  type InlineOptionsQuestion,
  inlineOptionsQuestionLine,
} from "@t3tools/shared/fwaiInlineOptionsBlock";
import {
  inlineAnswersFromMessage,
  namedInlineAnswers,
  parseInlineOptionsMessage,
} from "@t3tools/shared/fwaiInlineOptionsMessage";

import { jobCardsNamed, jobQuestionNumbers } from "@t3tools/shared/fwaiJobCards";

import {
  cardsOf,
  changeItem,
  clip,
  isOpen,
  type ItemOf,
  type JobDetail,
  newItem,
  progressed,
  type QuestionCard,
  questionsOf,
  type RequestPart,
  withItem,
} from "./jobModel.ts";
import {
  asOptions,
  bare,
  cardAsOptions,
  cardText,
  isOption,
  plainOption,
  same,
} from "./jobAnswers.ts";
import { type JobLanguage, notYet } from "./jobLanguage.ts";
import { newJob } from "./jobOperations.ts";
import { asksTheSame } from "./jobRepeats.ts";
import { SAYS } from "./jobSays.ts";
import { jobNamedIn } from "./jobUserWords.ts";

const textOf = (question: InlineOptionsQuestion) =>
  inlineOptionsQuestionLine(question) ?? question.label;
/** What an item keeps of a question's options. */
const optionsOf = (question: InlineOptionsQuestion) => {
  const recommended = question.options.filter((option) => option.recommended);
  const described = question.options.flatMap(({ label, description }) =>
    description === undefined ? [] : [[label, description] as const],
  );
  return {
    options: question.options.map((option) => option.label),
    ...(recommended.length === 0 ? {} : { recommended: recommended.map(({ label }) => label) }),
    ...(described.length === 0 ? {} : { descriptions: Object.fromEntries(described) }),
    multiple: question.multiple,
  };
};
/** The question that holds the shorter words, "the fix" in "which fix do you want?". */
const holds = (text: string, words: string) =>
  [...bare(words)].length > 1 && bare(text).includes(bare(words));
/** How much two texts have in common, by their pairs of characters: 1 for the same. */
const likeness = (left: string, right: string) => {
  const pairs = (text: string) => {
    const chars = [...bare(text)];
    return chars.slice(1).map((char, index) => `${chars[index]}${char}`);
  };
  const [a, rest] = [pairs(left), pairs(right)];
  const total = a.length + rest.length;
  let shared = 0;
  for (const pair of a) {
    const at = rest.indexOf(pair);
    if (at === -1) continue;
    rest.splice(at, 1);
    shared += 1;
  }
  return total === 0 ? 0 : (2 * shared) / total;
};
const ALIKE = 0.6;
const numbersIn = (text: string) => new Set(text.match(/\d+/gu) ?? []);
/** In nearly the same words, and of the same thing: "merge #10" is not "merge #11". */
const sameThing = (left: string, right: string) => {
  const [a, b] = [numbersIn(left), numbersIn(right)];
  return (
    likeness(left, right) >= ALIKE &&
    (a.size === 0 || b.size === 0 || (a.size === b.size && [...a].every((one) => b.has(one))))
  );
};

/** The question again as asked: the Bot repeats what is still open with each later reply. */
const isRepeat = (item: ItemOf<"question">, question: InlineOptionsQuestion) =>
  item.status === "open" &&
  item.body.source === "options" &&
  same(item.body.text, textOf(question)) &&
  item.body.options.length === question.options.length &&
  item.body.options.every((option, index) => option === question.options[index]!.label);

/** What `ask` said before the reply, and no block of it has taken up yet. */
export const isAnnouncement = (item: ItemOf<"question">, runId: string) =>
  item.status === "open" && item.body.source === "ask" && item.body.runId === runId;
/** Its words name the question or its label. */
const isAnnounced = (item: ItemOf<"question">, question: InlineOptionsQuestion, runId: string) =>
  isAnnouncement(item, runId) &&
  (same(item.body.text, textOf(question)) || same(item.body.text, question.label));

const cardOf = (
  question: InlineOptionsQuestion,
  messageId: string,
  now: number,
  place: number,
  over: string | undefined,
  part?: string,
): QuestionCard => ({
  messageId,
  optionsId: question.id,
  ...(part === undefined ? {} : { part }),
  label: question.label,
  ...(question.question === undefined ? {} : { question: textOf(question) }),
  ...(over === undefined ? {} : { over }),
  options: question.options.map(({ label }) => label),
  multiple: question.multiple,
  at: now,
  place,
});
/** The item's cards with one more; the same block again is the same card. */
const withCard = (item: ItemOf<"question">, card: QuestionCard) => [
  ...cardsOf(item).filter(
    ({ messageId, optionsId, part }) =>
      messageId !== card.messageId || optionsId !== card.optionsId || part !== card.part,
  ),
  card,
];

const findQuestion = (
  jobs: ReadonlyArray<JobDetail>,
  matches: (item: ItemOf<"question">, detail: JobDetail) => boolean,
) => {
  for (const [index, detail] of jobs.entries()) {
    const item = questionsOf(detail).find((one) => matches(one, detail));
    if (item !== undefined) return { index, item };
  }
  return undefined;
};

/** The only one of `parts` the block's words are held by, or that has the same options. */
const partAsked = <A extends { readonly part: RequestPart }>(
  parts: ReadonlyArray<A>,
  question: InlineOptionsQuestion,
): A | null => {
  const only = (found: ReadonlyArray<A>) => (found.length === 1 ? found[0]! : null);
  const alike = parts.filter(({ part }) => part.options.length === question.options.length);
  const said = alike.filter(({ part }) => saysPart(part, question));
  return only(said.length > 0 ? said : alike.filter(({ part }) => offersPart(part, question)));
};
const saysPart = (part: RequestPart, question: InlineOptionsQuestion) =>
  [question.label, textOf(question)].some((words) => holds(part.text, words));
const offersPart = (part: RequestPart, question: InlineOptionsQuestion) =>
  part.options.length === question.options.length &&
  part.options.every((option) =>
    question.options.some(({ label }) => same(plainOption(option), label)),
  );

/** The parts of a request that have no answer yet. */
const openParts = ({ status, body }: ItemOf<"question">): ReadonlyArray<RequestPart> =>
  status !== "open" || body.source !== "request"
    ? []
    : (body.parts ?? []).filter(({ id }) => body.given?.[id] === undefined);

/** The request, and its part, an unnumbered block passes on. */
const requestAsking = (jobs: ReadonlyArray<JobDetail>, question: InlineOptionsQuestion) =>
  partAsked(
    jobs.flatMap((detail, index) =>
      questionsOf(detail).flatMap((item) => openParts(item).map((part) => ({ index, item, part }))),
    ),
    question,
  );

/**
 * The part a number stands for: the one it gives, unless the block plainly asks another, and
 * without a usable one the part the block's words or options fit. Null: it cannot be told.
 */
const partNumbered = (
  item: ItemOf<"question">,
  number: number | null,
  question: InlineOptionsQuestion,
): RequestPart | null => {
  const { parts = [] } = item.body;
  if (parts.length === 1) return parts[0]!;
  const given = number === null ? undefined : parts[number - 1];
  const fits = partAsked(
    parts.map((part) => ({ part })),
    question,
  )?.part;
  if (given === undefined || fits === undefined) return given ?? fits ?? null;
  // The words tell more than the options, which several parts can share.
  if (saysPart(given, question)) return given;
  return saysPart(fits, question) || !offersPart(given, question) ? fits : given;
};

/**
 * What an agent of the job asks already, where the Bot registered it as a question of its own: in
 * nearly its words with its options, or marked as consent to the same thing. When in doubt both
 * stay, for one that is gone nobody answers.
 */
const askedByOwner = (
  detail: JobDetail,
  item: ItemOf<"question">,
  question: InlineOptionsQuestion,
) => {
  const { consent } = item.body;
  const part: RequestPart = {
    id: question.id,
    text: textOf(question),
    options: question.options.map(({ label }) => label),
    multiple: question.multiple,
  };
  const found = questionsOf(detail).flatMap((asked) =>
    openParts(asked)
      .filter((one) => {
        const theirs = asked.body.consent;
        if (theirs !== undefined || consent !== undefined) {
          return theirs?.action === consent?.action && sameThing(theirs!.for, consent!.for);
        }
        return [part, { ...part, text: item.body.text }].some((mine) => asksTheSame(mine, one, ""));
      })
      .map((one) => ({ item: asked, part: one })),
  );
  return found.length === 1 ? found[0]! : null;
};

/** Several jobs the Bot registered the same question for, one each; none when they differ. */
const askedForAll = (
  waitingFor: ReadonlyArray<JobDetail>,
  runId: string,
): ReadonlyArray<JobDetail> => {
  const asked = waitingFor.map((detail) =>
    questionsOf(detail).filter((item) => isAnnouncement(item, runId)),
  );
  const [first] = asked;
  return asked.length > 1 &&
    asked.every(
      (items) => items.length === 1 && likeness(items[0]!.body.text, first![0]!.body.text) >= ALIKE,
    )
    ? waitingFor
    : [];
};

/** The words over each question's block, by the question's id. */
const wordsBefore = (reply: string): ReadonlyMap<string, string> => {
  const before = new Map<string, string>();
  let words = "";
  let block: Array<string> | null = null;
  for (const line of reply.split("\n")) {
    if (block === null) {
      if (/^\s*(?:`{3,}|~{3,})\s*options\b/iu.test(line)) block = [line];
      else words += `${line}\n`;
      continue;
    }
    block.push(line);
    if (!/^\s*(?:`{3,}|~{3,})\s*$/u.test(line)) continue;
    const asked = parseInlineOptionsMessage(block.join("\n"))?.questions[0];
    if (asked !== undefined) before.set(asked.id, words);
    [block, words] = [null, ""];
  }
  return before;
};

/** The last sentence of the words over a card, when it leads up to the card: it asks, or ends in a colon. */
const askedIn = (words: string | undefined): string | undefined => {
  const line = words
    ?.trimEnd()
    .split("\n")
    .at(-1)
    ?.replaceAll(/[*_`#>]+/gu, "")
    .trim();
  const last = line?.split(/(?<=[。！？])|(?<=[.!?])\s+/u).findLast((part) => part.trim() !== "");
  if (last === undefined || !/[?？:：]$/u.test(last)) return undefined;
  return clip(last.replace(/[:：]$/u, "").trim(), 200) || undefined;
};

/**
 * Files each question of a finished reply: where it was asked before, where the Bot said it would
 * belong, in the job it or the words around it name, or in `byDefault`. `left` are those no job
 * could be named for.
 */
export const fileQuestions = (input: {
  readonly jobs: ReadonlyArray<JobDetail>;
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
  readonly reply: string;
  readonly messageId: string;
  readonly runId: string;
  /** When the run that wrote the reply began: what was settled before that is asked anew. */
  readonly startedAt: number;
  /** The job whose result, wake or answer led to this reply. */
  readonly byDefault: number | null;
  readonly now: number;
}): {
  readonly jobs: ReadonlyArray<JobDetail>;
  readonly left: ReadonlyArray<InlineOptionsQuestion>;
} => {
  const { now, runId, messageId } = input;
  const jobs = [...input.jobs];
  const placeOf = (question: InlineOptionsQuestion) => input.questions.indexOf(question);
  const announcing = jobs.flatMap(({ job, items }) =>
    items.some((item) => item.kind === "question" && isAnnouncement(item, runId)) ? [job.id] : [],
  );
  const before = wordsBefore(input.reply);
  const takeOver = (index: number, item: ItemOf<"question">, question: InlineOptionsQuestion) => {
    const { consent, source, text } = item.body;
    const over = askedIn(before.get(question.id));
    // What `ask` put in full, the card may call by one word. What the user agrees to is only what
    // they were shown.
    const said =
      source !== "ask"
        ? item.body.inFull
        : same(text, question.label) || (consent !== undefined && !holds(input.reply, text))
          ? undefined
          : text;
    const body = {
      ...bodyOf(question, messageId, runId, said ?? over),
      cards: withCard(item, cardOf(question, messageId, now, placeOf(question), over)),
      ...(consent === undefined || offersConsent(question, consent) ? {} : { consent: undefined }),
    };
    jobs[index] = changeItem(jobs[index]!, item, { body });
  };
  /** A card for a question that is on record: its own words stay, only the card is new. */
  const show = (
    index: number,
    item: ItemOf<"question">,
    question: InlineOptionsQuestion,
    part?: string,
    yes?: string,
  ) => {
    if (item.status === "open" && item.body.source !== "request") {
      takeOver(index, item, question);
      return;
    }
    jobs[index] = changeItem(jobs[index]!, item, {
      body: {
        cards: withCard(item, {
          ...cardOf(
            question,
            messageId,
            now,
            placeOf(question),
            askedIn(before.get(question.id)),
            part,
          ),
          ...(yes === undefined ? {} : { yes }),
        }),
      },
    });
  };
  const itemNumbered = (number: string) => findQuestion(jobs, (item) => `i${item.id}` === number);
  /** Still to be answered, or settled while the reply was being written. */
  const isCurrent = (index: number, item: ItemOf<"question">) =>
    item.status === "open"
      ? item.body.source !== "request" || isOpen(jobs[index]!)
      : (item.endedAt ?? 0) >= input.startedAt;
  /** A new question of the job, as its number names no question that takes an answer. */
  const add = (index: number, question: InlineOptionsQuestion) => {
    jobs[index] = progressed(
      withItem(
        jobs[index]!,
        optionsItem(
          question,
          messageId,
          runId,
          now,
          placeOf(question),
          askedIn(before.get(question.id)),
        ),
      ),
      now,
    );
  };
  /** The open job a number is of, for a block whose number did not find its question. */
  const jobByNumber = new Map<string, number>();
  /** What the block's number says; false when it names nothing that takes an answer. */
  const numbered = (question: InlineOptionsQuestion) => {
    let found = false;
    const unclear = new Set<number>();
    for (const { item: number, part } of jobQuestionNumbers(question.id)) {
      const known = itemNumbered(number);
      if (known === undefined) continue;
      const { index, item } = known;
      const twin = isAnnouncement(item, runId) ? askedByOwner(jobs[index]!, item, question) : null;
      if (twin !== null) {
        show(index, twin.item, question, twin.part.id, item.body.consent?.option);
        const into = `i${twin.item.id}`;
        jobs[index] = changeItem(jobs[index]!, item, {
          status: "dropped",
          endedAt: now,
          body: { into },
        });
        found = true;
        continue;
      }
      const asks = item.body.source === "request" ? partNumbered(item, part, question) : undefined;
      if (!isCurrent(index, item) || asks === null) {
        if (isOpen(jobs[index]!)) unclear.add(index);
        continue;
      }
      // Answered for an earlier card, and asked again: the new answer counts.
      if (asks !== undefined && (item.body.givenAt?.[asks.id] ?? 0) < input.startedAt) {
        const { [asks.id]: _old, ...given } = item.body.given ?? {};
        if (item.status === "open" && item.body.given?.[asks.id] !== undefined) {
          jobs[index] = changeItem(jobs[index]!, item, { body: { given } });
        }
      }
      show(index, itemNumbered(number)!.item, question, asks?.id);
      absorb(index, number, question);
      found = true;
    }
    if (!found && unclear.size === 1) {
      const [index] = unclear;
      jobByNumber.set(question.id, jobs[index!]!.job.id);
      return false;
    }
    // One choice for several: what it means for each of these is on record too.
    for (const index of unclear) {
      const again = questionsOf(jobs[index]!).find((item) => isRepeat(item, question));
      if (again === undefined) add(index, question);
      else takeOver(index, again, question);
    }
    return found || unclear.size > 0;
  };
  /**
   * The Bot registered for this reply what the job's owner had asked already: the two are one. Only
   * where the words say so, for another question of the same job is just that.
   */
  const absorb = (index: number, into: string, question: InlineOptionsQuestion) => {
    const asked = questionsOf(jobs[index]!).find((item) => `i${item.id}` === into);
    if (asked?.body.source !== "request") return;
    const twice = questionsOf(jobs[index]!).find(
      (item) =>
        isAnnouncement(item, runId) &&
        cardsOf(item).length === 0 &&
        !input.questions.some(({ id }) =>
          jobQuestionNumbers(id).some((number) => number.item === `i${item.id}`),
        ) &&
        (sameThing(item.body.text, asked.body.text) ||
          // Not by the subject alone: whether to merge the greeting is not which greeting.
          ([question.label, textOf(question)].some((words) => holds(item.body.text, words)) &&
            question.options.some(({ label }) => holds(item.body.text, label)))),
    );
    if (twice === undefined) return;
    jobs[index] = changeItem(jobs[index]!, twice, {
      status: "dropped",
      endedAt: now,
      body: { into },
    });
  };
  const unnumbered = input.questions.filter((question) => !numbered(question));
  /** Where a block without a number is looked for: jobs that are over ask nothing. */
  const openJobs = (question: InlineOptionsQuestion) => {
    const id = jobByNumber.get(question.id);
    return jobs.map((detail) =>
      isOpen(detail) && (id === undefined || detail.job.id === id)
        ? detail
        : { ...detail, items: [] },
    );
  };
  // Those announced in their own words first, so that none of them is taken for an older one.
  const unannounced = unnumbered.filter((question) => {
    const known = findQuestion(openJobs(question), (item) => isAnnounced(item, question, runId));
    if (known !== undefined) takeOver(known.index, known.item, question);
    return known === undefined;
  });
  // Then those an owner asked, which the Bot passes on in fewer words.
  const others = unannounced.filter((question) => {
    const found = requestAsking(openJobs(question), question);
    if (found === null) return true;
    show(found.index, found.item, question, found.part.id);
    absorb(found.index, `i${found.item.id}`, question);
    return false;
  });
  const waitingFor = jobs
    .filter(isOpen)
    .filter(({ items }) =>
      items.some((item) => item.kind === "question" && isAnnouncement(item, runId)),
    );
  /** The one question left is the one announcement left, however differently it was put. */
  const announced = others.length === 1 && waitingFor.length === 1 ? waitingFor[0]!.job.id : null;
  const forAll =
    others.length === 1 && !jobByNumber.has(others[0]!.id) ? askedForAll(waitingFor, runId) : [];
  if (forAll.length > 0) {
    // "May both be merged?" is one card for what was registered once for each.
    for (const { job } of forAll) {
      const index = jobs.findIndex((detail) => detail.job.id === job.id);
      const [item] = questionsOf(jobs[index]!).filter((one) => isAnnouncement(one, runId));
      takeOver(index, item!, others[0]!);
    }
    return { jobs, left: [] };
  }
  const left = others.filter((question) => {
    const open = jobs.filter(isOpen);
    const own =
      jobByNumber.get(question.id) ??
      jobNamedIn(open, [question.label, question.question, question.detail].join("\n"));
    const likely =
      own ??
      announced ??
      (announcing.length === 1 ? announcing[0]! : null) ??
      input.byDefault ??
      jobNamedIn(open, before.get(question.id) ?? "") ??
      jobNamedIn(open, input.reply);
    // A label alone, "Confirm", may be asked of two jobs: only a whole question tells them apart.
    const within = own ?? announced ?? (question.question === undefined ? likely : null);
    // What led to it may be over; then it is asked for no job, as when it was asked before.
    const over = within !== null && !open.some(({ job }) => job.id === within);
    const again = findQuestion(
      openJobs(question),
      (item, { job }) =>
        (within === null || (over ? job.unfiled : job.id === within)) && isRepeat(item, question),
    );
    if (again !== undefined) {
      takeOver(again.index, again.item, question);
      return false;
    }
    const index = jobs.findIndex((detail) => isOpen(detail) && detail.job.id === likely);
    if (index === -1) return true;
    const waiting = questionsOf(jobs[index]!).filter((item) => isAnnouncement(item, runId));
    if (others.length === 1 && waiting.length === 1) takeOver(index, waiting[0]!, question);
    else add(index, question);
    return false;
  });
  return { jobs, left };
};

/** The options block that asks a registered question; null where there is nothing to pick from. */
export const cardShown = (
  { id, body }: ItemOf<"question">,
  language: JobLanguage | null,
): string | null => {
  const options =
    body.options.length > 0
      ? body.options
      : body.consent === undefined
        ? []
        : [body.consent.option, notYet(language)];
  const line = (text: string) => text.replaceAll(/\s+/gu, " ").trim();
  const block = [
    "```options",
    `id: i${id}`,
    `question: ${line(body.text)}`,
    ...options.map((option) => `- ${line(option)}`),
    "```",
  ].join("\n");
  return parseInlineOptionsMessage(block) === null ? null : block;
};

type Body = ItemOf<"question">["body"];
const bodyOf = (
  question: InlineOptionsQuestion,
  messageId: string,
  runId: string,
  inFull: string | undefined,
): Body => ({
  text: textOf(question),
  label: question.label,
  ...(inFull === undefined || question.question !== undefined || same(inFull, question.label)
    ? {}
    : { inFull }),
  ...optionsOf(question),
  source: "options",
  optionsId: question.id,
  messageId,
  runId,
});
const optionsItem = (
  question: InlineOptionsQuestion,
  messageId: string,
  runId: string,
  now: number,
  place: number,
  inFull: string | undefined,
) =>
  newItem(
    "question",
    `options:${messageId}:${question.id}`,
    "open",
    {
      ...bodyOf(question, messageId, runId, inFull),
      cards: [cardOf(question, messageId, now, place, inFull)],
    },
    now,
  );

/** The job a reply's leftover questions become until the Bot says where they belong. */
export const unfiledQuestions = (
  questions: ReadonlyArray<InlineOptionsQuestion>,
  reply: string,
  messageId: string,
  runId: string,
  now: number,
): JobDetail => {
  const before = wordsBefore(reply);
  const places = parseInlineOptionsMessage(reply)?.questions ?? questions;
  const items = questions.map((question) =>
    optionsItem(
      question,
      messageId,
      runId,
      now,
      places.findIndex(({ id }) => id === question.id),
      askedIn(before.get(question.id)),
    ),
  );
  const { inFull, text } = items[0]!.body;
  return items.reduce<JobDetail>(
    withItem,
    newJob({ name: clip(inFull ?? text, 120), result: SAYS.answer, unfiled: true, now }),
  );
};

/** One option of the block is the consent, and it is the only pick: else it is a plain question. */
const offersConsent = (question: InlineOptionsQuestion, consent: FwaiJobConsent) =>
  !question.multiple &&
  question.options.filter(({ label }) => isOption(consent, label)).length === 1;

/**
 * `byUser`: the user's own, which the job's owner has yet to be told. `more` is what they had before
 * them, and the message when they answered in words.
 */
export const answered = (
  detail: JobDetail,
  item: ItemOf<"question">,
  answer: string,
  now: number,
  byUser = false,
  more: Pick<ItemOf<"question">["body"], "answeredBy" | "answerTo"> = {},
) =>
  progressed(
    changeItem(detail, item, {
      status: "answered",
      endedAt: now,
      body: {
        answer,
        ...(byUser ? { forOwner: true as const, byUser: true as const } : {}),
        ...more,
      },
    }),
    now,
  );

/** An answer to a subagent's question tool, sent to its request. */
export interface RequestAnswer {
  readonly threadId: string;
  readonly requestId: string;
  /** Null: the question needs no answer. */
  readonly answers: Readonly<Record<string, string | ReadonlyArray<string>>> | null;
}

/** The part's own option where the card's is that in other marks, else the card's words. */
const inItsWords = (part: RequestPart, picked: string) =>
  part.options.find((option) => same(plainOption(option), plainOption(picked))) ?? picked;

/**
 * What a card's answer does to a request: nothing yet while other parts are open, and otherwise
 * the whole answer for whoever asked. The record follows once the request says it was answered.
 */
const giveRequest = (
  item: ItemOf<"question">,
  card: QuestionCard,
  picked: ReadonlyArray<string>,
): {
  readonly given: Readonly<Record<string, string>>;
  readonly request?: RequestAnswer;
} | null => {
  const { parts = [], requestId, threadId, given = {} } = item.body;
  const part = parts.find(({ id }) => id === card.part);
  if (part === undefined || requestId === undefined || threadId === undefined) return null;
  const { consent } = item.body;
  const words = picked.map((one) =>
    inItsWords(
      part,
      consent !== undefined &&
        card.yes !== undefined &&
        same(plainOption(one), plainOption(card.yes))
        ? consent.option
        : one,
    ),
  );
  const next = { ...given, [part.id]: words.join(", ") };
  if (parts.some(({ id }) => next[id] === undefined)) return { given: next };
  return {
    given: next,
    request: {
      threadId,
      requestId,
      answers: Object.fromEntries(
        parts.map(({ id, multiple }) => [
          id,
          id === part.id && multiple && words.length > 1 ? words : next[id]!,
        ]),
      ),
    },
  };
};

interface AskedCard {
  readonly index: number;
  readonly item: ItemOf<"question">;
  readonly card: QuestionCard;
  readonly job: JobDetail["job"];
  /** It takes an answer. */
  readonly open: boolean;
}

/**
 * Closes the questions `text` answers with the lines the cards send. A card stays open until it is
 * answered, so an older reply's can be too: the one an answer names by its job is meant, else the
 * latest reply the lines fit. The Bot marks answers in other words. `over` are jobs that take no
 * answer, but whose cards still count where two of a reply read the same (`jobCardsNamed`).
 */
export const answerFromWindow = (
  jobs: ReadonlyArray<JobDetail>,
  text: string,
  now: number,
  over: ReadonlyArray<JobDetail> = [],
): {
  readonly jobs: ReadonlyArray<JobDetail>;
  readonly requests: ReadonlyArray<RequestAnswer & { readonly jobId: number }>;
} => {
  const asked = [...jobs, ...over]
    .flatMap((detail, index) =>
      questionsOf(detail).flatMap((item) =>
        cardsOf(item).map((card): AskedCard => ({
          index,
          item,
          card,
          job: detail.job,
          open:
            index < jobs.length &&
            item.status === "open" &&
            // An answer would set the thread that asked to work again: not for a job put aside.
            (item.body.source !== "request" || detail.job.judgment === "open") &&
            (card.part === undefined || item.body.given?.[card.part] === undefined),
        })),
      ),
    )
    .toSorted((left, right) => right.card.at - left.card.at || right.item.id - left.item.id);
  const replies = new Set(asked.flatMap(({ card, open }) => (open ? [card.messageId] : [])));
  for (const named of [true, false]) {
    for (const messageId of replies) {
      const cards = asked.filter(({ card }) => card.messageId === messageId);
      const given = answersTo(cards, text, named);
      if (given.length > 0) return giveAll(jobs, given, now);
    }
  }
  return { jobs, requests: [] };
};

/** The cards of one reply that `text` answers, with what it says of each. */
const answersTo = (cards: ReadonlyArray<AskedCard>, text: string, named: boolean) => {
  // One card can ask for several jobs, and is there once for each.
  const byId = Map.groupBy(
    cards.toSorted(
      (left, right) =>
        (left.card.place ?? 0) - (right.card.place ?? 0) || left.item.id - right.item.id,
    ),
    ({ card }) => card.optionsId,
  );
  const shown = [...byId.values()].map((held) => ({
    question: cardAsOptions(held[0]!.card),
    jobs: held.map(({ job, open }) => ({ id: job.id, name: job.body.name, open })),
  }));
  const names = jobCardsNamed(shown);
  const waiting = shown.flatMap(({ question, jobs }, index) =>
    jobs.some(({ open }) => open) ? [{ question, named: names[index]! }] : [],
  );
  // One message answers several at once: some of its lines name their job, the others need not.
  const { selections, custom } = named
    ? namedInlineAnswers(waiting, text)
    : inlineAnswersFromMessage(
        waiting.map(({ question }) => question),
        text,
      );
  return cards.flatMap((one) => {
    if (!one.open) return [];
    const picked = selections[one.card.optionsId] ?? [];
    const other = custom[one.card.optionsId];
    const answers = picked.length > 0 ? picked : other === undefined ? [] : [other];
    return answers.length === 0 ? [] : [{ ...one, answers }];
  });
};

const giveAll = (
  jobs: ReadonlyArray<JobDetail>,
  given: ReadonlyArray<AskedCard & { readonly answers: ReadonlyArray<string> }>,
  now: number,
) => {
  const next = [...jobs];
  const requests: Array<RequestAnswer & { readonly jobId: number }> = [];
  for (const { index, item: start, card, answers } of given) {
    // An earlier card of the same reply may have asked another part of it.
    const item = questionsOf(next[index]!).find(({ ref }) => ref === start.ref)!;
    if (item.body.source !== "request") {
      next[index] = answered(next[index]!, item, answers.join(", "), now, true, {
        answerTo: cardText(card),
      });
      continue;
    }
    const result = giveRequest(item, card, answers);
    if (result === null) continue;
    next[index] = progressed(
      changeItem(next[index]!, item, {
        body: {
          given: result.given,
          givenAt: { ...item.body.givenAt, [card.part!]: now },
          answerTo: cardText(card),
        },
      }),
      now,
    );
    if (result.request !== undefined) {
      requests.push({ ...result.request, jobId: next[index]!.job.id });
    }
  }
  return { jobs: next, requests };
};

/**
 * What the user wrote in a thread of the job answers its open question too, when it is the card's
 * lines or one option's exact name: a question is answered once, wherever that happens.
 */
export const answerFromThread = (
  start: JobDetail,
  text: string,
  now: number,
  messageId: string,
): JobDetail => {
  const words = (current: JobDetail, item: ItemOf<"question">, answer: string) =>
    answered(current, item, answer, now, false, {
      answeredBy: messageId,
      answerTo: item.body.inFull ?? item.body.text,
    });
  const open = questionsOf(start).filter(
    ({ status, body }) => status === "open" && body.source !== "request",
  );
  if (open.length === 0) return start;
  const answers = inlineAnswersFromMessage(open.map(asOptions), text);
  const detail = open.reduce((current, item) => {
    const picked = answers.selections[`i${item.id}`] ?? [];
    const answer = picked.length > 0 ? picked.join(", ") : answers.custom[`i${item.id}`];
    return answer === undefined ? current : words(current, item, answer);
  }, start);
  if (detail !== start) return detail;
  const named = open.filter(({ body }) => body.options.some((option) => same(option, text)));
  return named.length === 1 ? words(start, named[0]!, text.trim()) : start;
};
