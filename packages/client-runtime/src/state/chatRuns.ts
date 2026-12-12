// oxlint-disable effecttsgo/global-date -- Local calendar days for timeline rows, read in render outside an Effect runtime.
import type { ChatMessage } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** How far apart two messages of one person may be and still read as one run. */
const CHAT_RUN_GAP_MS = 5 * 60_000;

type RunMessage = Pick<ChatMessage, "authorKind" | "authorId" | "createdAt" | "recalled">;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** The reader's local calendar day of a time, `YYYY-MM-DD`. */
export function chatDayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Whether each message starts a run, the row that shows its author's avatar and name. Only a
 * person's messages join the one before: same person, same day, at most five minutes apart, with
 * nothing in between. AI replies, system messages and recall notes always stand alone.
 */
export function chatMessageRuns(messages: ReadonlyArray<RunMessage>): ReadonlyArray<boolean> {
  return messages.map((message, index) => {
    const previous = messages[index - 1];
    if (previous === undefined) return true;
    if (message.authorKind !== "user" || previous.authorKind !== "user") return true;
    if (message.recalled !== undefined || previous.recalled !== undefined) return true;
    if (message.authorId !== previous.authorId) return true;
    if (chatDayKey(message.createdAt) !== chatDayKey(previous.createdAt)) return true;
    const gap = Date.parse(message.createdAt) - Date.parse(previous.createdAt);
    return !(gap >= 0 && gap <= CHAT_RUN_GAP_MS);
  });
}

/**
 * How many system messages in a row start at `start`, on one day: they read as one line joined by
 * " · ". A recall note belongs to its message and is not one of them. 0 when `start` is not one.
 */
export function chatSystemRun(messages: ReadonlyArray<RunMessage>, start: number): number {
  const first = messages[start];
  if (first === undefined || !isSystem(first)) return 0;
  const day = chatDayKey(first.createdAt);
  let end = start + 1;
  while (
    end < messages.length &&
    isSystem(messages[end]!) &&
    chatDayKey(messages[end]!.createdAt) === day
  ) {
    end += 1;
  }
  return end - start;
}

function isSystem(message: RunMessage): boolean {
  return message.authorKind === "system" && message.recalled === undefined;
}

export type ChatTimelineEntry<T extends RunMessage> =
  | { readonly kind: "day"; readonly key: string; readonly at: string }
  | { readonly kind: "message"; readonly message: T; readonly startsRun: boolean }
  | { readonly kind: "system"; readonly messages: ReadonlyArray<T> };

/**
 * A timeline as rows: a day divider before each new local day, runs of system messages as one
 * row, and every other message marked with whether it starts a run.
 */
export function chatTimelineEntries<T extends RunMessage>(
  messages: ReadonlyArray<T>,
): ReadonlyArray<ChatTimelineEntry<T>> {
  const runs = chatMessageRuns(messages);
  const entries: Array<ChatTimelineEntry<T>> = [];
  let day: string | null = null;
  let index = 0;
  while (index < messages.length) {
    const message = messages[index]!;
    const key = chatDayKey(message.createdAt);
    if (key !== day) {
      entries.push({ kind: "day", key, at: message.createdAt });
      day = key;
    }
    const system = chatSystemRun(messages, index);
    if (system > 0) {
      entries.push({ kind: "system", messages: messages.slice(index, index + system) });
      index += system;
      continue;
    }
    entries.push({ kind: "message", message, startsRun: runs[index]! });
    index += 1;
  }
  return entries;
}

/**
 * A day divider's words: "Today", "Yesterday", else the date and weekday in `locale`, with the
 * year when it is not this year.
 */
export function chatDayLabel(
  iso: string,
  nowMs: number,
  resolve: M = mFallback,
  locale?: string,
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date(nowMs);
  const key = chatDayKey(iso);
  if (key === chatDayKey(now.toISOString())) {
    return resolve(msg({ context: "divider in a chat, messages from today" })`Today`);
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
  if (key === chatDayKey(yesterday.toISOString())) {
    return resolve(msg({ context: "divider in a chat, messages from yesterday" })`Yesterday`);
  }
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date);
}
