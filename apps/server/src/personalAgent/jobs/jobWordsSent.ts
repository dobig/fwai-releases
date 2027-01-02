// fwai: what the user writes to an agent of a job on its way there, wherever they wrote it. An answer
// in their own words goes with the rules for judging it, as the Bot's messages do. And once they
// write on after a yes, the owner reads that before its next action: it is not stopped for it, but a
// "wait, not yet" has to come before the merge. In memory: after a restart a run reads it all anyway.
import type { ThreadId } from "@t3tools/contracts";

import { plainOption, same } from "./jobAnswers.ts";
import { JUDGE, withContext } from "./jobContext.ts";
import { jobsLive } from "./jobsLive.ts";

let worksForJob: (threadId: string) => boolean = () => false;
/** Set by `JobService`, which knows them. */
export const jobThreadsAre = (are: typeof worksForJob) => {
  worksForJob = are;
};
export const isJobThread = (threadId: string) => jobsLive() && worksForJob(threadId);

/** What the user answered a card or a permission with, kept in the thread that asked. */
export const isCardReply = (messageId: string) =>
  messageId.startsWith("async-answer:") || messageId.startsWith("approval-feedback:");

interface Asked {
  readonly id: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string }>;
}

/** The answers as the agent that asked gets them. An option picked says all there is to it. */
export const answersForAgent = <Answers extends Readonly<Record<string, unknown>>>(
  command: {
    readonly threadId: ThreadId;
    readonly createdBy?: string | undefined;
    readonly actingAccountId?: string | undefined;
  },
  answers: Answers,
  /** The turn item that asks. */
  item: { readonly type: string; readonly questions?: ReadonlyArray<Asked> } | undefined,
): Answers => {
  if (
    command.createdBy === "agent" ||
    // A colleague's: nobody checked that these are the user's words.
    command.actingAccountId !== undefined ||
    !isJobThread(command.threadId)
  ) {
    return answers;
  }
  const judged = (asked: Asked | undefined, answer: string) =>
    answer.trim() === "" ||
    answer.includes(JUDGE) ||
    asked?.options.some(({ label }) => same(plainOption(label), plainOption(answer))) === true
      ? answer
      : withContext(
          answer,
          asked === undefined ? "" : `用户在卡片上回答的是：${JSON.stringify(asked.question)}`,
        );
  return Object.fromEntries(
    Object.entries(answers).map(([id, answer]) => {
      const asked = item?.questions?.find((question) => question.id === id);
      if (typeof answer === "string") return [id, judged(asked, answer)];
      return [
        id,
        Array.isArray(answer)
          ? answer.map((one: unknown) => (typeof one === "string" ? judged(asked, one) : one))
          : answer,
      ];
    }),
  ) as Answers;
};

/** A call is held back this often at most, should nothing tell that the agent has read the words. */
const HOLDS_MAX = 5;
const LOOKS_ONLY: ReadonlySet<string> = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "ToolSearch",
  "TodoWrite",
]);

interface Unread {
  readonly messageId: string;
  readonly words: string;
  /** The agent has it in line: from then on "completed" says that it was read. */
  inLine: boolean;
  holds: number;
}
/** By thread, in turn: a "thanks" right after it must not hide the "wait". */
const unread = new Map<string, ReadonlyArray<Unread>>();
const keep = (threadId: string, left: ReadonlyArray<Unread>) => {
  if (left.length === 0) unread.delete(threadId);
  else unread.set(threadId, left);
};

/** The user wrote on, and the message with it is on its way into the owner's running turn. */
export const wroteOn = (threadId: string, messageId: string, words: string) => {
  const others = (unread.get(threadId) ?? []).filter((one) => one.messageId !== messageId);
  unread.set(threadId, [...others, { messageId, words, inLine: false, holds: 0 }]);
};
/** How the message goes. It is stored as completed first, before the agent has it at all. */
export const messageIs = (threadId: string, messageId: string, status: string) => {
  const all = unread.get(threadId) ?? [];
  const more = all.find((one) => one.messageId === messageId);
  if (more === undefined) return;
  if (status === "pending") more.inLine = true;
  else if (more.inLine) {
    keep(
      threadId,
      all.filter((one) => one !== more),
    );
  }
};
/** Its turn is over: the next one starts with the message. */
export const turnOver = (threadId: string) => {
  unread.delete(threadId);
};

/** Why a tool call of the thread may not run yet; null when it may. */
export const checkUnread = (threadId: string, tool: string): string | null => {
  const more = unread.get(threadId);
  if (more === undefined || !jobsLive() || LOOKS_ONLY.has(tool)) return null;
  for (const one of more) one.holds += 1;
  keep(
    threadId,
    more.filter(({ holds }) => holds < HOLDS_MAX),
  );
  return `[fwai: this comes from fwai, not from the user.] 这一步还没有执行：你的用户刚刚又写了 ${more.map(({ words }) => JSON.stringify(words)).join("，")}。不是反悔就把这一步原样再做一次；反悔了、要等，就不要做。 This call did not run: your user has just written that. Unless it takes back or puts off what they agreed to, make the same call again and go on.`;
};
