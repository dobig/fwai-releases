// fwai: a group's scheduled task shows as its bot's owner chose (`ChatBotPolicy.scheduleDisplay`):
// as one card in the timeline, where its newest open run landed, one line per run, each opening
// that run in full, with runs its AI marked resolved left to the card's history; or each run in
// place, folded to one line or in full. Display only: unread counts, pushes and reads see every run.
import {
  type ChatBot,
  type ChatBotScheduleDisplay,
  type ChatMessage,
  chatBotScheduleDisplay,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { chatAttachmentsPreviewText } from "./chat.ts";
import {
  chatDayKey,
  chatDayLabel,
  type ChatTimelineEntry,
  chatTimelineEntries,
} from "./chatRuns.ts";

type FoldMessage = Pick<
  ChatMessage,
  | "seq"
  | "authorKind"
  | "authorId"
  | "createdAt"
  | "recalled"
  | "botRun"
  | "replyToSeq"
  | "system"
  | "botResolved"
>;

/** How many runs a card lists; the rest open from "See all". */
export const CHAT_SCHEDULE_CARD_ROWS = 3;

export const CHAT_SCHEDULE_RUN_COPY = {
  seeAll: msg({ context: "button, every run of a scheduled task in a group chat" })`See all`,
  back: msg({ context: "button, from one run of a scheduled task back to all its runs" })`Back`,
  resolved: msg({
    context: "badge on a run of a scheduled task in a group chat that its AI marked as handled",
  })`Resolved`,
};

export const chatScheduleRunCopy = {
  runCount: (count: number, resolve: M = mSource) =>
    count === 1
      ? resolve(msg({ context: "how many times a scheduled task has run" })`1 run`)
      : resolve(msg({ context: "how many times a scheduled task has run" })`${{ count }} runs`),
};

/**
 * The scheduled task an AI's reply is the run of: only the reply the task woke itself, not a
 * person's or another AI's answer to it, and none taken back.
 */
function chatScheduleRunOf(
  message: FoldMessage,
): { readonly scheduleId: string; readonly scheduleName: string } | null {
  if (message.authorKind !== "bot" || message.recalled !== undefined) return null;
  const run = message.botRun;
  if (run === undefined || run.hop !== 1 || run.trigger?.kind !== "schedule") return null;
  return { scheduleId: run.trigger.scheduleId, scheduleName: run.trigger.scheduleName };
}

export interface ChatScheduleCard<T> {
  readonly scheduleId: string;
  readonly scheduleName: string;
  /** Newest first: its newest open run, then the loaded earlier open runs nobody answered. */
  readonly runs: ReadonlyArray<T>;
  /** What "See all" lists, newest first: `runs` with the resolved runs among them. */
  readonly history: ReadonlyArray<T>;
  /** A run someone answered, kept in place as a card of its own; not counted with its task. */
  readonly answered: boolean;
}

export interface ChatScheduleFold<T> {
  /**
   * What the timeline shows: earlier and resolved runs and the "task ran" notes of runs that
   * replied left out.
   */
  readonly messages: ReadonlyArray<T>;
  /** By the seq each card shows at: a task's newest run, or an answered run's own. */
  readonly cards: ReadonlyMap<number, ChatScheduleCard<T>>;
  /** Each run left out, by seq: the seq of the card that holds it, where a jump to it lands. */
  readonly heldBy: ReadonlyMap<number, number>;
  /**
   * Each run of a task with every run resolved, which has no card, by seq: its task's id, so a
   * jump to it opens the run in full.
   */
  readonly hiddenScheduleOf: ReadonlyMap<number, string>;
  /** Each run of a bot that shows its runs in place, by seq: folded to a line, or in full. */
  readonly inPlace: ReadonlyMap<number, Exclude<ChatBotScheduleDisplay, "card">>;
}

/** How each bot of a group shows its runs, by bot id; one not among them shows a card. */
export function chatScheduleDisplayOf(
  bots: ReadonlyArray<Pick<ChatBot, "id" | "policy">>,
): (botId: string) => ChatBotScheduleDisplay {
  const byBot = new Map(bots.map((bot) => [bot.id, chatBotScheduleDisplay(bot.policy)]));
  return (botId) => byBot.get(botId) ?? "card";
}

/**
 * Folds each task's runs into its newest open one (an answered one stays as a card of one);
 * resolved runs are only in the card's history, and a run that replied drops its "task ran" note.
 * A bot set to `inline` or `full` (`displayOf`) keeps each run in place; `inline` drops the note.
 * `fold` false leaves everything as it is.
 */
export function chatFoldScheduleRuns<T extends FoldMessage>(
  messages: ReadonlyArray<T>,
  fold: boolean,
  displayOf: (botId: string) => ChatBotScheduleDisplay = () => "card",
): ChatScheduleFold<T> {
  const byTask = new Map<string, Array<{ readonly message: T; readonly name: string }>>();
  const inPlace = new Map<number, Exclude<ChatBotScheduleDisplay, "card">>();
  const notes = new Set<number>();
  if (fold) {
    for (const message of messages) {
      const run = chatScheduleRunOf(message);
      if (run === null) continue;
      const display = displayOf(message.authorId);
      if (display !== "card") {
        inPlace.set(message.seq, display);
        if (display === "inline" && message.replyToSeq !== null) notes.add(message.replyToSeq);
        continue;
      }
      const runs = byTask.get(run.scheduleId) ?? [];
      runs.push({ message, name: run.scheduleName });
      byTask.set(run.scheduleId, runs);
    }
  }
  if (byTask.size === 0 && notes.size === 0) {
    return { messages, cards: new Map(), heldBy: new Map(), hiddenScheduleOf: new Map(), inPlace };
  }
  const answered = new Set<number>();
  for (const message of messages) {
    if (message.replyToSeq !== null) answered.add(message.replyToSeq);
  }
  const cards = new Map<number, ChatScheduleCard<T>>();
  const heldBy = new Map<number, number>();
  const hiddenScheduleOf = new Map<number, string>();
  for (const [scheduleId, task] of byTask) {
    // Timelines run oldest first; the newest run's name is the task's name now.
    const newestFirst = [...task].reverse();
    const scheduleName = newestFirst[0]!.name;
    const anchor = newestFirst.find((run) => run.message.botResolved === undefined);
    const held = newestFirst.filter((run) => run !== anchor && !answered.has(run.message.seq));
    if (anchor !== undefined) {
      const history = newestFirst
        .filter((run) => run === anchor || held.includes(run))
        .map((run) => run.message);
      cards.set(anchor.message.seq, {
        scheduleId,
        scheduleName,
        runs: history.filter((message) => message.botResolved === undefined),
        history,
        answered: false,
      });
      for (const run of held) heldBy.set(run.message.seq, anchor.message.seq);
    } else {
      for (const run of held) hiddenScheduleOf.set(run.message.seq, scheduleId);
    }
    for (const run of newestFirst) {
      if (run === anchor || !answered.has(run.message.seq)) continue;
      const runs = [run.message];
      cards.set(run.message.seq, { scheduleId, scheduleName, runs, history: runs, answered: true });
    }
    for (const run of task) {
      if (run.message.replyToSeq !== null) notes.add(run.message.replyToSeq);
    }
  }
  const shown = messages.filter(
    (message) =>
      !heldBy.has(message.seq) &&
      !hiddenScheduleOf.has(message.seq) &&
      !(notes.has(message.seq) && message.system?.type === "schedule_fired"),
  );
  return { messages: shown, cards, heldBy, hiddenScheduleOf, inPlace };
}

/** The card listing all of a task's runs, as "See all" opens it: never an answered run's own. */
export function chatScheduleTaskCard<T>(
  fold: ChatScheduleFold<T>,
  scheduleId: string,
): ChatScheduleCard<T> | undefined {
  for (const card of fold.cards.values()) {
    if (card.scheduleId === scheduleId && !card.answered) return card;
  }
  return undefined;
}

/**
 * Whether a card holds a run it does not list among its lines, a resolved one included: a jump to
 * that run lands on the card and opens the run in full.
 */
export function chatScheduleRunHidden<T extends Pick<ChatMessage, "seq">>(
  card: ChatScheduleCard<T>,
  seq: number,
): boolean {
  const line = card.runs.findIndex((run) => run.seq === seq);
  return line === -1
    ? card.history.some((run) => run.seq === seq)
    : line >= CHAT_SCHEDULE_CARD_ROWS;
}

/** Whether a card has runs past its lines, resolved ones included: it offers "See all". */
export function chatScheduleCardHasMore<T>(card: ChatScheduleCard<T>): boolean {
  return card.history.length > Math.min(card.runs.length, CHAT_SCHEDULE_CARD_ROWS);
}

export type ChatScheduleTimelineEntry<T> = {
  readonly kind: "schedule";
  readonly message: T;
  readonly startsRun: boolean;
  readonly card: ChatScheduleCard<T>;
};

/** A run shown in place, folded to a line or in full as a message. */
export type ChatScheduleRunTimelineEntry<T> = {
  readonly kind: "scheduleRun";
  readonly message: T;
  readonly startsRun: boolean;
  readonly display: Exclude<ChatBotScheduleDisplay, "card">;
  readonly scheduleName: string;
};

/** `chatTimelineEntries` of a fold, with each card as one entry where it shows. */
export function chatScheduleTimelineEntries<T extends FoldMessage>(
  fold: ChatScheduleFold<T>,
): ReadonlyArray<
  ChatTimelineEntry<T> | ChatScheduleTimelineEntry<T> | ChatScheduleRunTimelineEntry<T>
> {
  return chatTimelineEntries(fold.messages).map((entry) => {
    if (entry.kind !== "message") return entry;
    const card = fold.cards.get(entry.message.seq);
    if (card !== undefined) return { ...entry, kind: "schedule" as const, card };
    const display = fold.inPlace.get(entry.message.seq);
    const run = display === undefined ? null : chatScheduleRunOf(entry.message);
    return display === undefined || run === null
      ? entry
      : { ...entry, kind: "scheduleRun" as const, display, scheduleName: run.scheduleName };
  });
}

const FENCE = /^(?:`{3,}|~{3,})/u;
const RULE = /^(?:[-*_]\s*){3,}$/u;
const TABLE_RULE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/u;

/** One line of Markdown as plain text: its marks gone, the words and emoji kept. */
function plainLine(line: string): string {
  let text = line.trim();
  if (FENCE.test(text) || RULE.test(text) || TABLE_RULE.test(text)) return "";
  text = text
    .replace(/^(?:>\s*)+/u, "")
    .replace(/^#{1,6}(?:\s+|$)/u, "")
    .replace(/\s+#+\s*$/u, "")
    .replace(/^(?:[-*+]|\d{1,9}[.)])\s+/u, "")
    .replace(/^\[[ xX]\]\s+/u, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/gu, "$1")
    .replace(/<\/?[A-Za-z][^>]*>/gu, "")
    .replace(/`+([^`]*)`+/gu, "$1")
    .replace(/(\*{1,3})(?=\S)([^]*?\S)\1/gu, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=\S)([^]*?\S)\1(?![\p{L}\p{N}_])/gu, "$2")
    .replace(/~~(?=\S)([^]*?\S)~~/gu, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/gu, "$1")
    .replace(/^\|\s*|\s*\|$/gu, "")
    .replace(/\s*\|\s*/gu, " · ")
    .replace(/\s+/gu, " ");
  text = text.trim();
  // What is left of a mark on a line of its own, such as a lone "**".
  return /^[*_~`#>|=+-]*$/u.test(text) ? "" : text;
}

/**
 * A run's line on its card: the first line of its reply with text, as plain text, else what it
 * carries ("[Image]").
 */
export function chatScheduleRunTitle(
  message: Pick<ChatMessage, "body" | "attachments">,
  resolve: M = mSource,
): string {
  for (const line of message.body.split(/\r?\n/u)) {
    const text = plainLine(line);
    if (text !== "") return text;
  }
  return chatAttachmentsPreviewText(message.attachments ?? [], resolve);
}

/** A run line's time: the time of day for today's, else the day ("Yesterday", the date). */
export function chatScheduleRunTime(
  iso: string,
  nowMs: number,
  timeOfDay: (iso: string) => string,
  resolve: M = mSource,
  locale?: string,
): string {
  // oxlint-disable-next-line effecttsgo/global-date -- the reader's local day, read in render
  return chatDayKey(iso) === chatDayKey(new Date(nowMs).toISOString())
    ? timeOfDay(iso)
    : chatDayLabel(iso, nowMs, resolve, locale);
}
