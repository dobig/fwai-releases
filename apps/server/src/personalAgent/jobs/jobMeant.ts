// fwai: which job the user's words in the window are for. The Bot reads what they mean; the record
// only knows a job by its name in full, or as the one thing they had just been asked. What it knows
// goes ahead at once, a name in part is the Bot's to place, and for the rest the Bot asks once.
import { parseInlineOptionsMessage } from "@t3tools/shared/fwaiInlineOptionsMessage";

import { cardText } from "./jobAnswers.ts";
import { cardsOf, clip, type ItemOf, itemsOf, type JobDetail, questionsOf } from "./jobModel.ts";
import {
  isBrief,
  jobsNamedIn,
  jobsThen,
  onlyAssents,
  plain,
  USER_WORDS_MAX,
  type UserMessage,
  type WindowReply,
  type WordsAround,
} from "./jobUserWords.ts";

type Question = ItemOf<"question">;

const ACTIONS = /合并|合进|合入|推送|部署|发布|上线|提交|\b(?:merge|push|deploy|release|ship)\b/giu;
/** What can stand for a name: any two characters of it that follow each other, or a word. */
const partsOf = ({ job }: JobDetail): ReadonlySet<string> => {
  const text = [job.body.name, ...job.body.aliases]
    .join("\n")
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(ACTIONS, " ");
  return new Set([
    ...[...text.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(([, pair]) => pair!),
    ...(text.match(/[\p{Script=Latin}\p{N}]{3,}/gu) ?? []).filter((word) => !/^\d+$/u.test(word)),
  ]);
};
/** Whether `said` has a part of this job's name that no other job has: enough for the Bot to say so. */
const partlyNames = (detail: JobDetail, jobs: ReadonlyArray<JobDetail>, said: string) => {
  const text = said.normalize("NFKC").toLowerCase();
  const others = jobs.filter(({ job }) => job.id !== detail.job.id).map(partsOf);
  return [...partsOf(detail)].some(
    (part) => text.includes(part) && !others.some((parts) => parts.has(part)),
  );
};

interface Waiting {
  readonly job: number;
  readonly at: number;
  /** One card can ask for several jobs. */
  readonly key: string;
  readonly text: string;
  /** The reply that has its card; absent for one that came up by itself. */
  readonly messageId?: string;
  /** Absent for a permission, which only its card answers. */
  readonly item?: Question;
}

const letters = (text: string) => text.replaceAll(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
/** The question as the user had it before them when they wrote; null when they had not. */
export const shownBy = (
  item: Question,
  at: number,
  replies: ReadonlyArray<WindowReply>,
): Omit<Waiting, "job"> | null => {
  if (item.status === "dropped" || (item.endedAt !== null && item.endedAt < at)) return null;
  const card = cardsOf(item).findLast((one) => one.at <= at);
  if (card !== undefined) {
    const { messageId, optionsId } = card;
    return { at: card.at, key: `${messageId}:${optionsId}`, text: cardText(card), messageId, item };
  }
  const { inFull, runId, source, text } = item.body;
  const since = item.startedAt ?? 0;
  const words = inFull ?? text;
  if (since > at) return null;
  if (source === "request") return { at: since, key: item.ref, text: words, item };
  // What the Bot says it asks is no question they saw, until a reply of its has it.
  const reply = replies.findLast((one) => one.runId === runId && one.at <= at);
  return reply !== undefined && letters(reply.text).includes(letters(words))
    ? { at: reply.at, key: item.ref, text: words, messageId: reply.messageId, item }
    : null;
};
/** All that waited for the user when they wrote. */
export const waitingThen = (around: WordsAround, message: UserMessage): ReadonlyArray<Waiting> => [
  ...jobsThen(around, message).flatMap((detail) =>
    questionsOf(detail).flatMap((item): ReadonlyArray<Waiting> => {
      const shown = shownBy(item, message.at, around.replies);
      return shown === null ? [] : [{ job: detail.job.id, ...shown }];
    }),
  ),
  ...around.permissions.flatMap(({ job, at }, index): ReadonlyArray<Waiting> =>
    at <= message.at ? [{ job, at, key: `permission:${index}`, text: "" }] : [],
  ),
];

/** The user's message in the window before this one. */
const previousTo = ({ users }: WordsAround, { id }: UserMessage) =>
  users[users.findIndex((one) => one.id === id) - 1];

const withoutBlocks = (text: string) =>
  text.replaceAll(/^\s*(`{3,}|~{3,})[\s\S]*?^\s*\1\s*$/gmu, "\n");
/** "回“都合”或说哪一份就行": how to answer the question before it, and none of its own. */
const SAYS_HOW =
  /[说回答][^。！!；;]*哪[个份件种些一][^。！!；;]*(?:就行|就好|即可|都行|也行)[^\p{L}\p{N}]*$/u;
/** What a reply asks, by its form alone: "合不合您定" asks as much as "合吗？". */
export const questionsIn = (text: string) =>
  withoutBlocks(text)
    .split(/(?<=[。！？!?；;\n])/u)
    .map(plain)
    .filter(
      (line) =>
        /[?？][\s*_"”」)）]*$/u.test(line) ||
        (/(\p{Script=Han})不\1|是否|哪[个份件种些一]/u.test(line) && !SAYS_HOW.test(line)),
    );

interface Asked {
  readonly jobs: ReadonlySet<number>;
  /** The cards that asked; none for a question in the Bot's own words. */
  readonly cards: ReadonlyArray<Waiting>;
}
const NOTHING_ASKED: Asked = { jobs: new Set(), cards: [] };
/** What a reply of the Bot's asked, if anything; null where it does not say of which job. */
const askedIn = (
  { messageId, text }: WindowReply,
  waiting: ReadonlyArray<Waiting>,
  names: (text: string) => ReadonlySet<number>,
): Asked | null => {
  const cards = waiting.filter((one) => one.messageId === messageId);
  if (cards.length === 0 && parseInlineOptionsMessage(text) !== null) return null;
  const each = questionsIn(text)
    // The words that lead up to a card are its question.
    .filter((line) => !cards.some((card) => card.text.includes(line) || line.includes(card.text)))
    .map(names);
  const inWords =
    each.length === 1 && each[0]!.size === 0 && cards.length === 0
      ? [names(withoutBlocks(text))]
      : each;
  return inWords.some(({ size }) => size === 0)
    ? null
    : {
        jobs: new Set([...cards.map(({ job }) => job), ...inWords.flatMap((ids) => [...ids])]),
        cards,
      };
};

/** The jobs the Bot spoke of; `inPart`: also by a part of the name, as it often shortens them. */
const spokenOf =
  (known: ReadonlyArray<JobDetail>, inPart: boolean) =>
  (text: string): ReadonlySet<number> =>
    new Set([
      ...jobsNamedIn(known, text),
      ...(inPart
        ? known.flatMap((detail) => (partlyNames(detail, known, text) ? [detail.job.id] : []))
        : []),
    ]);

/** What the user had been asked right before they wrote this, with no word of theirs in between. */
const justAsked = (message: UserMessage, around: WordsAround, inPart = false): Asked | null => {
  const since = previousTo(around, message)?.at ?? 0;
  const names = spokenOf([...jobsThen(around, message), ...around.lately], inPart);
  const waiting = waitingThen(around, message);
  const cameUp = waiting.filter((one) => one.messageId === undefined && one.at >= since);
  const last = around.replies.findLast(({ at }) => at >= since && at <= message.at);
  const asked = last === undefined ? NOTHING_ASKED : askedIn(last, waiting, names);
  if (asked === null) return null;
  if (last !== undefined && !cameUp.some(({ at }) => at >= last.at)) {
    if (asked.jobs.size > 0) return asked;
    // It told them something since the cards came up: that has to be of the same jobs alone.
    const told = names(last.text);
    const asking = new Set(cameUp.map(({ job }) => job));
    if (told.size !== asking.size || [...told].some((job) => !asking.has(job))) return null;
  }
  // Nobody can say yes to a permission in words.
  return cameUp.some(({ item }) => item === undefined)
    ? null
    : {
        jobs: new Set([...asked.jobs, ...cameUp.map(({ job }) => job)]),
        cards: [...asked.cards, ...cameUp],
      };
};
/** Cards that come up this close together were seen as one. */
const TOGETHER_MS = 3_000;
/**
 * Whom the user had been asked about last before they wrote this, so that a name in part is no
 * other's then; null when nobody asked them anything since what they wrote before. A question asks
 * of the jobs it has in full, if any: "碟子说明测试过了，要合吗？" does not ask of "测试清单".
 */
const askedOf = (message: UserMessage, around: WordsAround) => {
  const { answers, at: wroteAt, id, own } = message;
  const { replies, users } = around;
  const jobs = jobsThen(around, message);
  // What they write in several messages at once all comes after the same question.
  let first = users.findIndex((one) => one.id === id);
  while (first > 0) {
    const [previous, next] = [users[first - 1]!, users[first]!];
    const isApart =
      replies.some(({ at }) => at >= previous.at && at <= next.at) ||
      jobs.some((detail) => isOnRecord(detail, previous));
    if (isApart) break;
    first -= 1;
  }
  const since = users[first - 1]?.at ?? 0;
  const known = [...jobs, ...around.lately];
  const named = (text: string) => {
    const inFull = jobsNamedIn(known, text);
    return inFull.size > 0 ? inFull : spokenOf(known, true)(text);
  };
  // A card they picked on is answered with that: what they add at length says itself what it is of.
  const isMore = answers.length > 0 && !isBrief(own);
  const waiting = waitingThen(around, message).filter(
    ({ job }) => !isMore || !answers.includes(job),
  );
  const asks: Array<{
    readonly at: number;
    readonly jobs: Iterable<number>;
    readonly question: string;
  }> = [
    ...waiting.flatMap(({ at, job, messageId, text }) =>
      messageId === undefined && at >= since ? [{ at, jobs: [job], question: text }] : [],
    ),
    ...(answers.length > 0 && !isMore ? [{ at: wroteAt, jobs: answers, question: "" }] : []),
  ];
  /** Spoken of since, asked about or not. */
  const told = new Set(asks.flatMap((one) => [...one.jobs]));
  for (const { at, messageId, text } of replies) {
    if (at < since || at > wroteAt) continue;
    for (const job of named(text)) told.add(job);
    const hasCard = parseInlineOptionsMessage(text) !== null;
    if (hasCard && isMore) continue;
    const cards = waiting.filter((one) => one.messageId === messageId);
    const lines = questionsIn(text);
    if (!hasCard && cards.length === 0 && lines.length === 0) continue;
    const isUnfiled = hasCard && cards.length === 0;
    asks.push({
      at: Math.max(at, ...cards.map((card) => card.at)),
      jobs: [
        ...cards.map(({ job }) => job),
        ...(isUnfiled ? [text] : lines).flatMap((line) => {
          const names = named(line);
          // One that names none is of what the reply is about.
          return [...(names.size > 0 || cards.length > 0 ? names : named(withoutBlocks(text)))];
        }),
      ],
      question: lines.at(-1) ?? cards.at(-1)?.text ?? plain(text),
    });
  }
  if (asks.length === 0) return null;
  const lastAt = Math.max(...asks.map(({ at }) => at));
  const last = asks.filter(({ at }) => at >= lastAt - TOGETHER_MS);
  return {
    jobs: new Set(last.flatMap((one) => [...one.jobs])),
    told,
    question: last.at(-1)!.question,
  };
};

/** What they had just been asked, in the words they were asked in; null when nothing. */
export const questionBefore = (message: UserMessage, around: WordsAround): string | null =>
  message.turn === undefined ? null : askedOf(message, around)?.question || null;

/**
 * Tells the Bot, which takes the words for this job's, that they came right after a question about
 * another; null when that is not why they are not.
 */
export const askedInstead = (
  detail: JobDetail,
  message: UserMessage,
  around: WordsAround,
): string | null => {
  if (message.turn === undefined || message.decides !== undefined) return null;
  const asked = askedOf(message, around);
  if (asked === null || asked.jobs.has(detail.job.id)) return null;
  const names = [...jobsThen(around, message), ...around.lately].flatMap(({ job }) =>
    asked.jobs.has(job.id) && !job.unfiled ? [`“${job.body.name}”`] : [],
  );
  const what = names.length > 0 ? names.join("、") : `“${clip(asked.question, 200)}”`;
  return `用户刚被问的是${what}，这句话只能算在那上面，没有记到“${detail.job.body.name}”。如果你觉得用户说的是“${detail.job.body.name}”，先问一句，写全名。 Your user had just been asked about something else, so these words are not taken for this job. If you think they mean it, ask them that first, in one sentence.`;
};
const saysAll = (text: string) =>
  !onlyAssents(text) && /都|全部|两[个份件]|\b(?:all|both)\b/iu.test(text);

/** "三份都合", and not "测试都过了，合吧": it is the jobs that are all meant. */
const ALL_OF_THEM =
  /(?:都|全部?|一起)(?:可以|能|直接|给我)?(?:合|推|部署|发|上线)|\b(?:merge|push|deploy|ship|release)\s+(?:them\s+)?(?:all|both)\b/iu;

/** Whether "all" can be all that waits: the Bot has just spoken of that, and asked nothing else. */
const asksForAll = (message: UserMessage, around: WordsAround) => {
  const since = previousTo(around, message)?.at ?? 0;
  const names = spokenOf([...jobsThen(around, message), ...around.lately], true);
  const waiting = waitingThen(around, message);
  const last = around.replies.findLast(({ at }) => at >= since && at <= message.at);
  return (
    last === undefined ||
    (askedIn(last, waiting, names) !== null &&
      (waiting.some(({ at }) => at >= last.at) || names(last.text).size > 0))
  );
};

/** Whether the message is on record for the job, as words or as a pick on its card. */
export const isOnRecord = (detail: JobDetail, { answers, id }: UserMessage) =>
  answers.includes(detail.job.id) ||
  itemsOf(detail, "note").some(({ body }) => body.messageId === id && body.heard !== true) ||
  questionsOf(detail).some(({ body }) => body.answeredBy === id);

/** Whether they wrote it before the Bot was done with the message before it. */
export const isAtOnce = (previous: UserMessage, message: UserMessage, around: WordsAround) =>
  (previous.turn?.to ?? 0) >= message.at ||
  !around.replies.some(({ at }) => at >= previous.at && at <= message.at);

/** They write on from words that are on this job's record: a "wait, not yet" must reach it. */
const goesOn = (detail: JobDetail, message: UserMessage, around: WordsAround) => {
  const previous = previousTo(around, message);
  return (
    previous !== undefined && isOnRecord(detail, previous) && isAtOnce(previous, message, around)
  );
};

/**
 * How the user's words are this job's. `clear`: the record knows it. `partly`: they, or the question
 * they answer, have a part of its name, and the Bot says which job that is. `goes on`: they add to words on its record that the
 * Bot is not done with. Null: nothing says it, so the Bot asks them once.
 */
export type Standing = "clear" | "partly" | "goes on";
export const standingOf = (
  detail: JobDetail,
  message: UserMessage,
  around: WordsAround,
): Standing | null => {
  const { answers, at, own, turn } = message;
  const { id } = detail.job;
  if (message.decides !== undefined) return message.decides === id ? "clear" : null;
  if (own === "" || own.length > USER_WORDS_MAX) return null;
  if (turn === undefined) {
    return detail.runs.some((run) => run.threadId === message.threadId) ? "clear" : null;
  }
  const openedAt = around.openedAt.get(id);
  if (openedAt === undefined) return null;
  const jobs = jobsThen(around, message);
  const named = jobsNamedIn(jobs, own);
  const hasPart = partlyNames(detail, jobs, own) ? "partly" : null;
  if (at <= openedAt) {
    // What the job was opened for was written before it, in the turn that opened it.
    if (!(turn.from <= openedAt && openedAt <= turn.to)) return null;
    const isOlder = (other: number) => (around.openedAt.get(other) ?? 0) < at;
    return named.has(id) || (!isBrief(own) && (named.size === 0 || ![...named].every(isOlder)))
      ? "clear"
      : hasPart;
  }
  if (named.has(id)) return "clear";
  // Right after a question about another job, a part of this one's name is only like it.
  const about = askedOf(message, around);
  const isOfAnother = about !== null && !about.jobs.has(id);
  const isPartly = isOfAnother ? null : hasPart;
  if (named.size > 0 || jobsNamedIn(around.lately, own).size > 0) return isPartly;
  // Written under a pick on a card.
  if (answers.length > 0) return answers.length === 1 && answers[0] === id ? "clear" : isPartly;
  const isOthers = jobs.some((other) => other.job.id !== id && partlyNames(other, jobs, own));
  const isAsked = (asked: Asked | null) =>
    asked?.jobs.has(id) === true &&
    (asked.jobs.size === 1 ||
      (saysAll(own) && !isOthers) ||
      (asked.cards.length === asked.jobs.size &&
        new Set(asked.cards.map(({ key }) => key)).size === 1));
  if (isOfAnother && !(ALL_OF_THEM.test(own) && about.told.has(id))) return null;
  if (isAsked(justAsked(message, around))) return "clear";
  if (isPartly !== null) return isPartly;
  const asked = justAsked(message, around, true);
  // A name in part has to tell it only from the others that were asked about.
  const among = jobs.filter(({ job }) => asked?.jobs.has(job.id) === true);
  if (asked?.jobs.has(id) === true && partlyNames(detail, among, own)) return "partly";
  if (!isOthers && isAsked(asked)) return "partly";
  if (
    !isOthers &&
    saysAll(own) &&
    waitingThen(around, message).some(({ job, item }) => job === id && item !== undefined) &&
    asksForAll(message, around)
  ) {
    return "partly";
  }
  return !isOthers && goesOn(detail, message, around) ? "goes on" : null;
};

/** The card of this job they wrote right after; none when they name the job: that tells no card. */
export const askedLast = (detail: JobDetail, message: UserMessage, around: WordsAround) => {
  const jobs = jobsThen(around, message);
  const { own } = message;
  return jobsNamedIn(jobs, own).has(detail.job.id) || partlyNames(detail, jobs, own)
    ? undefined
    : (justAsked(message, around)?.cards ?? [])
        .filter(({ job }) => job === detail.job.id)
        .toSorted((left, right) => left.at - right.at)
        .at(-1)?.item;
};

/** The question of this job that its words answer without the Bot saying which: its card goes. */
export const questionAnswered = (
  detail: JobDetail,
  message: UserMessage,
  around: WordsAround,
): Question | null => {
  if (message.turn === undefined || !message.now) return null;
  const last = askedLast(detail, message, around);
  const shown = questionsOf(detail).filter(
    (item) => shownBy(item, message.at, around.replies) !== null,
  );
  const item = last ?? (shown.length === 1 ? shown[0] : undefined);
  if (item === undefined) return null;
  const { consent, source } = item.body;
  // Longer words can say something else than what the Bot's own card asks.
  return consent !== undefined ||
    source === "request" ||
    (last !== undefined && isBrief(message.own))
    ? (questionsOf(detail).find(({ ref, status }) => ref === item.ref && status === "open") ?? null)
    : null;
};
