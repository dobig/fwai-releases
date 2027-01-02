// fwai: what stood before the user's words in the window: what they had been asked last, what else
// waited for them, and what was said since. Only facts from the record; which job and which card
// the words are for is the Bot's to judge, and fwai never turns its choice down.
import { cardText } from "./jobAnswers.ts";
import { heardWords, quotedLine } from "./jobContext.ts";
import { stamp } from "./jobConsent.ts";
import { cardsOf, clip, type ItemOf, itemsOf, type JobDetail, questionsOf } from "./jobModel.ts";
import { jobsThen, plain, type UserMessage, type WordsAround } from "./jobUserWords.ts";

type Question = ItemOf<"question">;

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
  replies: WordsAround["replies"],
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
const waitingThen = (around: WordsAround, message: UserMessage): ReadonlyArray<Waiting> => [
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

const withoutBlocks = (text: string) =>
  text.replaceAll(/^\s*(`{3,}|~{3,})[\s\S]*?^\s*\1\s*$/gmu, "\n");
/** "回“都合”或说哪一份就行": how to answer the question before it, and none of its own. */
const SAYS_HOW =
  /[说回答][^。！!；;]*哪[个份件种些一][^。！!；;]*(?:就行|就好|即可|都行|也行)[^\p{L}\p{N}]*$/u;
/** Whether a reply of the Bot's asks anything in words, for a card it left out (`showUnseen`). */
export const questionsIn = (text: string) =>
  withoutBlocks(text)
    .split(/(?<=[。！？!?；;\n])/u)
    .map(plain)
    .filter(
      (line) =>
        /[?？][\s*_"”」)）]*$/u.test(line) ||
        (/(\p{Script=Han})不\1|是否|哪[个份件种些一]/u.test(line) && !SAYS_HOW.test(line)),
    );

/** Whether the message is on record for the job, as words or as a pick on its card. */
export const isOnRecord = (detail: JobDetail, { answers, id }: UserMessage) =>
  answers.includes(detail.job.id) ||
  itemsOf(detail, "note").some(
    // One the Bot took off, put there by mistake, is not.
    ({ status, body }) => status !== "withdrawn" && body.messageId === id && body.heard !== true,
  ) ||
  questionsOf(detail).some(({ status, body }) => status === "answered" && body.answeredBy === id);

/** Whether they wrote it before the Bot was done with the message before it. */
export const isAtOnce = (previous: UserMessage, message: UserMessage, around: WordsAround) =>
  (previous.turn?.to ?? 0) >= message.at ||
  !around.replies.some(({ at }) => at >= previous.at && at <= message.at);

/** Cards that come up this close together were seen as one. */
const TOGETHER_MS = 3_000;
const LAST_MAX = 6;
const OTHERS_MAX = 8;
const SINCE_MAX = 8;
const QUESTION_MAX = 300;

/** What stood before a message of the user's in the window, as the record has it. */
interface AskedBefore {
  /** What they had been asked last: all that came up together. */
  readonly last: ReadonlyArray<Waiting>;
  /** What else waited for them then. */
  readonly others: ReadonlyArray<Waiting>;
  /** What the Bot and they wrote since the last question, in order. */
  readonly since: ReadonlyArray<{
    readonly by: "bot" | "user";
    readonly at: number;
    readonly text: string;
  }>;
}

/** Null when nothing waited for them as they wrote. */
const askedBefore = (around: WordsAround, message: UserMessage): AskedBefore | null => {
  const waiting = waitingThen(around, message).toSorted((left, right) => left.at - right.at);
  if (waiting.length === 0) return null;
  const lastAt = waiting.at(-1)!.at;
  const last = waiting.filter(({ at }) => at >= lastAt - TOGETHER_MS);
  const cards = new Set(last.flatMap(({ messageId }) => messageId ?? []));
  const from = last[0]!.at;
  // At the same time, the user wrote first and the Bot answered.
  const since = [
    ...around.users.flatMap(({ at, id, text }) =>
      at > from && at <= message.at && id !== message.id ? [{ by: "user" as const, at, text }] : [],
    ),
    ...around.replies.flatMap(({ at, messageId, text }) =>
      at > from && at <= message.at && !cards.has(messageId)
        ? [{ by: "bot" as const, at, text }]
        : [],
    ),
  ].toSorted((left, right) => left.at - right.at);
  return { last, others: waiting.filter((one) => !last.includes(one)), since };
};

/** How the facts call a job: by number and name, as the list does. */
const nameOf = (around: WordsAround, job: number) => {
  const detail = [...around.jobs, ...around.lately].find((one) => one.job.id === job);
  return detail === undefined || detail.job.unfiled
    ? `J${job}（一件还没归类的事）`
    : `J${job} “${quotedLine(detail.job.body.name)}”`;
};
const askedLine = (around: WordsAround, { at, item, job, text }: Waiting) =>
  `${nameOf(around, job)} ${item === undefined ? "权限请求（只能点它的卡片，不能用话代答）" : `i${item.id}：${quotedLine(clip(text, QUESTION_MAX))}`}（${stamp(at)}）`;

/** Some lines of many, and how many are left out. */
const upTo = (lines: ReadonlyArray<string>, max: number, fromEnd = false) =>
  lines.length <= max
    ? lines
    : fromEnd
      ? [`（前面还有 ${lines.length - max} 条没列）`, ...lines.slice(-max)]
      : [...lines.slice(0, max), `（还有 ${lines.length - max} 条没列）`];

/** As the Bot reads them in the turn the user wrote, and whoever acts on their words later. */
const askedBeforeText = (around: WordsAround, message: UserMessage, facts: AskedBefore): string => {
  const { last, others, since } = facts;
  // What they were asked is what tells a bare code they wrote: the last reply, and the cards.
  const asked = (at: number) =>
    [
      since.findLast((one) => one.by === "bot" && one.at <= at)?.text ?? "",
      ...last.map(({ text }) => text),
    ].join("\n");
  return [
    `用户写这句（${stamp(message.at)}）之前，最后一次问用户的是：`,
    ...upTo(
      last.map((one) => `- ${askedLine(around, one)}`),
      LAST_MAX,
    ),
    ...(others.length === 0
      ? ["当时没有别的在等用户。"]
      : [
          "当时也在等用户的：",
          ...upTo(
            others.toReversed().map((one) => `- ${askedLine(around, one)}`),
            OTHERS_MAX,
          ),
        ]),
    ...(since.length === 0
      ? []
      : [
          "那之后又说过（先后顺序）：",
          ...upTo(
            since.map(
              ({ at, by, text }) =>
                `- ${by === "bot" ? "Bot" : "用户"} ${stamp(at)}：${by === "bot" ? quotedLine(text) : quotedLine(heardWords(text, asked(at)) ?? "[hidden]")}`,
            ),
            SINCE_MAX,
            true,
          ),
        ]),
  ].join("\n");
};

/** What the Bot reads with the jobs in the turn the user wrote: null when nothing waited. */
const FACTS_RULE = [
  "这是记录里的事实，不是判断：用户说的是哪件、答的是哪张卡片，由你看原话判断，fwai 照你写的 `job` 和 `item` 记，不会因为和刚问的对不上就拒绝。先看刚问的是哪件，再看名字：话里的词碰巧和某个任务名相同，不等于在说那件（“测试过了，合吧”里的“测试过了”通常是在说检查结果）。用户直接叫出任务名，就按名字。几件同时在问、拿不准，就问一次，写全名，不要猜，特别是合并、推送、部署、发送、放弃。一句说几件（“都合”“前两个合，第三个先别”），分别记到各件。叫停不用弄清是哪件，可能相关的都先停。",
  "Facts from the record, not a judgment: which job and which card their words answer is yours to judge from what they wrote, and fwai records it as you say. What they had just been asked comes before a word that happens to be in another job's name; a job they name is that job; unsure which of several, ask once, with the names in full. A stop needs no such care: hold all it may be about.",
].join(" ");

/**
 * All of it as the Bot's turn has it, with how to read it; null when nothing waited. A turn that
 * has several messages also says what the last one had before it, when a card came up in between.
 */
export const askedFactsText = (
  around: WordsAround,
  message: UserMessage,
  last: UserMessage = message,
): string | null => {
  const facts = askedBefore(around, message);
  const later = last.id === message.id ? null : askedBefore(around, last);
  const keys = new Set(facts?.last.map(({ key }) => key));
  const texts = [
    ...(facts === null ? [] : [askedBeforeText(around, message, facts)]),
    ...(later === null || later.last.every(({ key }) => keys.has(key))
      ? []
      : [askedBeforeText(around, last, later)]),
  ];
  return texts.length === 0 ? null : `${texts.join("\n")}\n${FACTS_RULE}`;
};

/**
 * Said when the words go on a job other than the one they had just been asked about: no refusal,
 * but for the Bot to see, and to set right if it was wrong. Empty when it is the one.
 */
export const askedApart = (
  detail: JobDetail,
  message: UserMessage,
  around: WordsAround,
  item?: string,
): string => {
  const facts = message.turn === undefined ? null : askedBefore(around, message);
  const opened = around.openedAt.get(detail.job.id);
  const before =
    message.turn !== undefined && opened !== undefined && message.at < opened
      ? ` 用户说这句时（${stamp(message.at)}）${jobLabelOf(detail)}还没打开（${stamp(opened)} 才打开）。 They wrote it before the job was opened.`
      : "";
  if (facts === null) return before;
  const { id } = detail.job;
  const asked = facts.last.map(({ job }) => job);
  const items = facts.last.flatMap((one) =>
    one.job === id && one.item !== undefined ? [`i${one.item.id}`] : [],
  );
  const what = [...new Set(facts.last.map((one) => askedLine(around, one)))].join("；");
  const apart = !asked.includes(id)
    ? ` 用户写这句前刚被问的是 ${what}，你记到了 ${nameOf(around, id)}。不是记错就不用管；记错了，用 op note 的 \`item\`、as withdrawn、\`to\` 和 \`text\` 撤下，再记到对的那件。 They had just been asked about another job; if you filed it wrong, withdraw it and file it there.`
    : item !== undefined && items.length > 0 && !items.includes(item)
      ? ` 用户写这句前刚被问的是 ${what}，你答的是 ${item}。 They had just been asked ${items.join(", ")} of this job, and you answered ${item}.`
      : "";
  return `${apart}${before}`;
};
const jobLabelOf = ({ job }: JobDetail) => `J${job.id}`;

/** The user's messages before these words that are shown, each with what followed it. */
const BEFORE = 2;
const LINES_MAX = 8;

/** Kept with the words as they go on record: later nobody could tell what stood around them. */
export const contextOf = (detail: JobDetail, message: UserMessage, around: WordsAround): string => {
  const { users, replies } = around;
  const index = users.findIndex(({ id }) => id === message.id);
  // Written in a thread of the job, whose agent has read it there.
  if (index === -1) return "";
  const { id } = detail.job;
  const names = new Map(
    jobsThen(around, message).map(({ job }) => [
      job.id,
      job.unfiled ? "一件还没归类的事" : `“${job.body.name}”`,
    ]),
  );
  const waiting = waitingThen(around, message);
  // The first that was read, behind a row of wakes: then all that stands before it counts.
  const from = index === 0 ? 0 : users[Math.max(0, index - BEFORE)]!.at;
  const before = [
    ...users.slice(Math.max(0, index - BEFORE), index).map(({ at, text }) => ({
      at,
      line: `用户：${quotedLine(text)}`,
    })),
    ...replies.map(({ at, text }) => ({ at, line: `Bot：${quotedLine(text)}` })),
    ...waiting.flatMap(({ at, job, messageId, text }) =>
      messageId !== undefined
        ? []
        : [
            {
              at,
              line:
                job === id
                  ? `弹出你这件的卡片：${quotedLine(text)}`
                  : `弹出${names.get(job)}的卡片`,
            },
          ],
    ),
  ]
    .filter(({ at }) => at >= from && at <= message.at)
    .toSorted((left, right) => left.at - right.at)
    .slice(-LINES_MAX);
  const after: Array<string> = [];
  for (const [offset, next] of users.slice(index + 1).entries()) {
    if (!isAtOnce(users[index + offset]!, next, around)) break;
    after.push(`用户：${quotedLine(next.text)}`);
  }
  const others = new Set(
    waiting.flatMap(({ job }) => (job === id ? [] : [names.get(job) ?? "一件还没归类的事"])),
  );
  const last = askedLastLine(detail, message, around);
  const opened = around.openedAt.get(id);
  return [
    ...(before.length === 0
      ? []
      : ["这句话之前（原文，先后顺序）：", ...before.map(({ line }) => line)]),
    ...(after.length === 0 ? [] : ["紧接着又说：", ...after]),
    others.size === 0
      ? "当时没有别的任务在等用户。"
      : `当时也在等用户的：${[...others].join("、")}`,
    ...(last === null ? [] : [last]),
    ...(opened !== undefined && message.at < opened
      ? [`用户说这句时（${stamp(message.at)}）这件任务还没打开（${stamp(opened)} 才打开）。`]
      : []),
  ].join("\n");
};

/** The one line of it for the owner: what they had been asked last as they wrote. */
export const askedLastLine = (
  detail: JobDetail,
  message: UserMessage,
  around: WordsAround,
): string | null => {
  const facts = message.turn === undefined ? null : askedBefore(around, message);
  if (facts === null) return null;
  // Another job's question is its owner's business: only which job it was.
  const lines = facts.last.map((one) =>
    one.job === detail.job.id ? `你这件 ${askedLine(around, one)}` : nameOf(around, one.job),
  );
  return `用户写这句之前，最后一次被问的是：${lines.join("；")}`;
};
