// fwai: a group's scheduled task shows as one card in the timeline, where its newest run landed;
// its earlier runs open from the card. Display only: unread counts, pushes and reads see every run.
import type { ChatMessage } from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { type ChatTimelineEntry, chatTimelineEntries } from "./chatRuns.ts";

type FoldMessage = Pick<
  ChatMessage,
  "seq" | "authorKind" | "authorId" | "createdAt" | "recalled" | "botRun" | "replyToSeq" | "system"
>;

export const CHAT_SCHEDULE_RUN_COPY = {
  history: msg({ context: "button, earlier runs of a scheduled task in a group chat" })`History`,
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
  /** Its newest run, which the card shows, then the loaded earlier runs nobody answered. */
  readonly runs: ReadonlyArray<T>;
}

export interface ChatScheduleFold<T> {
  /** What the timeline shows: earlier runs and the "task ran" notes of runs that replied left out. */
  readonly messages: ReadonlyArray<T>;
  /** By the seq of each task's newest run. */
  readonly cards: ReadonlyMap<number, ChatScheduleCard<T>>;
  /** Each run left out, by seq: the seq of the card that holds it, where a jump to it lands. */
  readonly heldBy: ReadonlyMap<number, number>;
}

/**
 * Folds each task's runs into its newest; an earlier run someone answered stays in place for its
 * answer. A run that replied drops its "task ran" note, as its card or chip says the same; one
 * with no reply keeps it, with what failed under it. `fold` false leaves everything as it is.
 */
export function chatFoldScheduleRuns<T extends FoldMessage>(
  messages: ReadonlyArray<T>,
  fold: boolean,
): ChatScheduleFold<T> {
  const byTask = new Map<string, Array<{ readonly message: T; readonly name: string }>>();
  if (fold) {
    for (const message of messages) {
      const run = chatScheduleRunOf(message);
      if (run === null) continue;
      const runs = byTask.get(run.scheduleId) ?? [];
      runs.push({ message, name: run.scheduleName });
      byTask.set(run.scheduleId, runs);
    }
  }
  if (byTask.size === 0) return { messages, cards: new Map(), heldBy: new Map() };
  const answered = new Set<number>();
  for (const message of messages) {
    if (message.replyToSeq !== null) answered.add(message.replyToSeq);
  }
  const cards = new Map<number, ChatScheduleCard<T>>();
  const heldBy = new Map<number, number>();
  const notes = new Set<number>();
  for (const [scheduleId, task] of byTask) {
    // Timelines run oldest first; the newest run's name is the task's name now.
    const [newest, ...earlier] = [...task].reverse();
    const held = earlier.filter((run) => !answered.has(run.message.seq));
    cards.set(newest!.message.seq, {
      scheduleId,
      scheduleName: newest!.name,
      runs: [newest!, ...held].map((run) => run.message),
    });
    for (const run of held) heldBy.set(run.message.seq, newest!.message.seq);
    for (const run of task) {
      if (run.message.replyToSeq !== null) notes.add(run.message.replyToSeq);
    }
  }
  const shown = messages.filter(
    (message) =>
      !heldBy.has(message.seq) &&
      !(notes.has(message.seq) && message.system?.type === "schedule_fired"),
  );
  return { messages: shown, cards, heldBy };
}

export type ChatScheduleTimelineEntry<T> = {
  readonly kind: "schedule";
  readonly message: T;
  readonly startsRun: boolean;
  readonly card: ChatScheduleCard<T>;
};

/** `chatTimelineEntries` of a fold, with each scheduled task as one card entry at its newest run. */
export function chatScheduleTimelineEntries<T extends FoldMessage>(
  fold: ChatScheduleFold<T>,
): ReadonlyArray<ChatTimelineEntry<T> | ChatScheduleTimelineEntry<T>> {
  return chatTimelineEntries(fold.messages).map((entry) => {
    if (entry.kind !== "message") return entry;
    const card = fold.cards.get(entry.message.seq);
    return card === undefined ? entry : { ...entry, kind: "schedule" as const, card };
  });
}
