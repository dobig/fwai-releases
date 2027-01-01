// fwai: an agent that cannot answer what a task below it asks leaves that question to the user, who
// has it on a card already. One that asks them again, in words of its own, would put a second card
// next to it, and whichever is answered leaves the other open.
import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";

import { bare, plainOption } from "./jobAnswers.ts";
import { type ItemOf, type JobDetail, questionsOf, type RequestPart } from "./jobModel.ts";

/** What a text says, for comparing: Chinese by pairs of characters, other scripts by words. */
const partsOf = (text: string) =>
  new Set([
    ...[...text.matchAll(/\p{Script=Han}{2,}/gu)].flatMap(([run]) => {
      const chars = [...run];
      return chars.slice(1).map((char, index) => `${chars[index]}${char}`);
    }),
    ...(text
      .toLowerCase()
      .replaceAll(/\p{Script=Han}/gu, " ")
      .match(/[\p{L}\p{N}]{3,}/gu) ?? []),
  ]);
/** Files and numbered things: "make it 30s" is not "make it 60s", nor is one that names neither. */
const NAMES = /[\w-]*[\p{L}\p{N}_-](?:[./][\w-]+)+|\b[\w-]*\d[\w-]*\b/gu;
const namedIn = (text: string) =>
  new Set((text.match(NAMES) ?? []).map((name) => name.split("/").at(-1)!.toLowerCase()));

/** What a text asks, without what is said around it; all of it when nothing there is a question. */
const questionsIn = (text: string) => {
  const parts = text.split(/(?<=[？。！；：\n])|(?<=[?.!;:])(?=\s|$)/u);
  const asked = parts.filter((part) => /[？?]\s*$/u.test(part));
  return (asked.length === 0 ? [text] : asked).map((part) => partsOf(part.replaceAll(NAMES, " ")));
};
const ALIKE = 0.9;
const share = (of: ReadonlySet<string>, other: ReadonlySet<string>) =>
  of.size === 0 ? 0 : [...of].filter((part) => other.has(part)).length / of.size;
/** Both ways: "skip the tests, then go on?" holds all of "go on?" and is another question. */
const areAlike = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  share(left, right) >= ALIKE && share(right, left) >= ALIKE;
/** "继续吗？", "用哪个颜色？" can be asked of anything. */
const SHORT = 4;

const holdsAll = (options: ReadonlyArray<string>, others: ReadonlyArray<string>) =>
  options.every((option) =>
    others.some((one) => bare(plainOption(one)) === bare(plainOption(option))),
  );
const offersTheSame = (left: RequestPart, right: RequestPart) =>
  holdsAll(left.options, right.options) && holdsAll(right.options, left.options);

/**
 * Whether `again` asks what `asked` does; `by` is what the asker of that is called. Only what is
 * nearly the same is: a question too many costs the user a moment, one that is gone costs more.
 */
export const asksTheSame = (again: RequestPart, asked: RequestPart, by: string): boolean => {
  const [mine, theirs] = [again, asked].map(({ text }) => namedIn(text)) as [
    Set<string>,
    Set<string>,
  ];
  if (mine.size !== theirs.size || ![...theirs].every((name) => mine.has(name))) return false;
  const both = again.options.length > 0 && asked.options.length > 0;
  if (both && !offersTheSame(again, asked)) return false;
  const left = questionsIn(by === "" ? again.text : again.text.replaceAll(by, " "));
  const right = questionsIn(asked.text);
  const isShort = right.some(({ size }) => size <= SHORT);
  if (isShort && !both) return false;
  return (
    left.every((one) => right.some((other) => areAlike(one, other))) &&
    right.every((one) => left.some((other) => areAlike(one, other)))
  );
};

export interface Repeat {
  readonly item: ItemOf<"question">;
  /** The questions below that stand for it: more than one when it asks several of theirs at once. */
  readonly of: readonly [ItemOf<"question">, ...ReadonlyArray<ItemOf<"question">>];
}

/** The open questions of the job's agents that only repeat one a task below theirs still asks. */
export const repeatsIn = (
  detail: JobDetail,
  /** The threads above one, nearest first. */
  above: ReadonlyMap<string, ReadonlyArray<string>>,
  titleOf: (threadId: string) => string,
): ReadonlyArray<Repeat> => {
  const open = questionsOf(detail).filter(
    ({ status, body }) => status === "open" && body.source === "request",
  );
  // From the bottom up, so that what stands for two is never itself a repeat.
  const depth = ({ body }: ItemOf<"question">) => above.get(body.threadId ?? "")?.length ?? 0;
  const found: Array<Repeat> = [];
  for (const item of open.toSorted((left, right) => depth(right) - depth(left))) {
    // The pick its agent takes for consent has to come to that agent.
    if (item.body.consent !== undefined) continue;
    const below = open.filter(
      (one) =>
        above.get(one.body.threadId ?? "")?.includes(item.body.threadId ?? "") === true &&
        !found.some((repeat) => repeat.item === one),
    );
    const { parts = [] } = item.body;
    const matches = parts.map((part) =>
      below.find((one) =>
        one.body.parts?.some((asked) =>
          asksTheSame(part, asked, titleOf(one.body.threadId ?? "").trim()),
        ),
      ),
    );
    const [first, ...others] = new Set(matches);
    if (first === undefined || others.includes(undefined)) continue;
    found.push({ item, of: [first, ...others.filter((one) => one !== undefined)] });
  }
  return found;
};

/** What the agent gets in place of an answer. */
export const repeatText = (title: string) =>
  agentFacingMcpText(
    `[fwai, not your user] No answer: the task ${JSON.stringify(title)} asks them this already, on a card they have in front of them, and their answer goes straight to it. Leave it to them. Do not ask it again in other words and do not answer for them. Go on with what else there is, or end your turn: you get a message when that task is done. If you meant something else, ask that, and say what it is about.`,
  );
