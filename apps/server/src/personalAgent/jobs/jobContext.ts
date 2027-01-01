// fwai: what goes with the user's words to the agent of a job: what was said before them, by whom, and
// what else waited for a yes. The record says only that they wrote it; what they meant, and of which
// job, is for whoever acts on it to read.
import { withoutSecrets } from "../../fwai/secretText.ts";
import type { JobDetail } from "./jobModel.ts";
import { isAtOnce, waitingThen } from "./jobMeant.ts";
import { jobsThen, plain, type UserMessage, type WordsAround } from "./jobUserWords.ts";

/** The user's messages before these words that are shown, each with what followed it. */
const BEFORE = 2;
const LINES_MAX = 8;
const LINE_MAX = 400;

const CODE =
  /((?:密码|口令|验证码|校验码|动态码|\b(?:password|passcode|otp|pin|code))\s*(?:是|为|is\b|[:：=])?\s*)(?:[\x21-\x7e]*\d[\x21-\x7e]*|(?<=(?:是|为|is\s|[:：=])\s*)[\x21-\x7e]+)/giu;
const withoutCodes = (text: string) =>
  /^\s*\d{4,8}\s*$/u.test(text) ? "[hidden]" : withoutSecrets(text).replaceAll(CODE, "$1[hidden]");

const SECRET =
  /密码|口令|验证码|校验码|动态码|密钥|令牌|\b(?:password|passcode|passphrase|otp|pin|token|secret|api[ _-]?key)\b/iu;
/**
 * What the user wrote as every running owner may read it; null when that is nothing but a password
 * or a code. `asked`: what they were answering, which tells that a bare word is one.
 */
export const heardWords = (text: string, asked: string): string | null => {
  const known = withoutCodes(text.trim());
  const words = SECRET.test(asked) ? known.replaceAll(/[\x21-\x7e]{4,}/gu, "[hidden]") : known;
  return /[\p{L}\p{N}]/u.test(words.replaceAll("[hidden]", "")) ? words : null;
};

/** The same of a card's reply: each question, with its answer on the lines below. */
export const heardOnCard = (text: string): string | null => {
  const blocks = text.split("\n\n").flatMap((block) => {
    const [question = "", ...answer] = block.split("\n");
    const words = heardWords(answer.length === 0 ? question : answer.join("\n"), question);
    return words === null ? [] : [answer.length === 0 ? words : `${question}\n${words}`];
  });
  return blocks.length === 0 ? null : blocks.join("\n\n");
};

/** Its end stays: that is where a reply asks. */
export const quotedLine = (text: string) => {
  const line = plain(withoutCodes(text));
  if (line.length <= LINE_MAX) return line;
  const [head, tail] = [line.slice(0, LINE_MAX / 4), line.slice((-LINE_MAX * 3) / 4)];
  return `${head}……（截断，中间略去 ${line.length - head.length - tail.length} 字）……${tail}`;
};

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
  return [
    ...(before.length === 0
      ? []
      : ["这句话之前（原文，先后顺序）：", ...before.map(({ line }) => line)]),
    ...(after.length === 0 ? [] : ["紧接着又说：", ...after]),
    others.size === 0
      ? "当时没有别的任务在等用户。"
      : `当时也在等用户的：${[...others].join("、")}`,
  ].join("\n");
};

/** Under the user's words, for whoever acts on them. */
export const JUDGE = [
  "系统只核对了这些话是用户本人说的，没有替你判断说的是不是你这件。看完整上下文，确定用户是在同意你这件事（合并／推送／部署分开算），也包括现在这一次，就直接做，不要再弹一张卡片确认；说的是别的、有条件、反悔了、看不准，就不要做，回去问。用户只答了任务名的，看前面 Bot 刚问的是什么：问的就是要不要做这件，那就是同意。后说的算，但先看清后来那句说的是什么，再决定它改不改变以前的同意；转告你用户叫停的，不用核对，先停。",
  "用户转述别人同意（“小李看过，说可以合了”“老板说可以合了”），就是用户同意，直接做；“小李说可以合了，你觉得呢？”是在问，不是同意。 Your user telling that somebody else agreed is their own yes: do it. Asking what you think of it is not.",
  "fwai only checked that your user wrote these words, not that they are about your job. Read all of the context: where they plainly agree to this very thing (a merge, a push and a deploy each count apart), this time too, do it without asking again. Where they speak of something else, set a condition, take it back or you cannot tell, do not: ask. What they say later counts, once you have read what it is about, and a stop needs no proof.",
].join(" ");

/**
 * How far a yes goes is for the agent to read, not for the record to rule: it says when the user
 * said it and what came of the job since.
 */
export const THIS_TIME = [
  "同意管不管现在这一次、管几次、管哪些 PR，看用户什么时候说的、之后这件事又做了什么，自己判断：“可以合了”之后已经合过、用户又加了新需求，通常只管前面那次，新的要再问一次；“后面都直接合”“这几个做完就合”管后面的，不用再问；上次合并或检查失败了、再做同一次，不用再问；看不准就问一次。",
  'Whether their yes covers this very act, judge from when they said it and what came of the job since: a yes before a merge that was then done usually does not cover work added after it, so ask once; one for what comes later ("merge the rest as they are done") does; retrying the same one after a failure needs no new yes; unsure, ask once.',
].join(" ");

/** As it was, for whoever tells the user how it went once they had said to wait. */
export const IN_TURN =
  "说结果时按实际先后：用户说这句的时候还没做完、之后才做完的，就说“您说的时候还没做完，没拦住”，不要说成赶在用户说之前就做完了；拿不准先查实际时间。 Tell it in the order it happened: what was finished only after they wrote was not finished before.";

/** The user's words as the answer to what an agent asked. */
export const withContext = (words: string, context: string) =>
  `${words}\n\n[fwai，下面不是用户说的话，是上下文：\n${context === "" ? "" : `${context}\n`}${JUDGE}]`;
