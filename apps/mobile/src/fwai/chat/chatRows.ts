import {
  type ChatBotFailureNotice,
  type ChatBotOfflineNotice,
  chatFoldScheduleRuns,
  chatMessageRuns,
  type ChatScheduleCard,
  chatScheduleTimelineEntries,
  type RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import type {
  ChatBotDeliverySummary,
  ChatBotScheduleDisplay,
  ChatConversationKind,
  ChatMessage,
} from "@t3tools/contracts";

export type Row =
  | { readonly kind: "day"; readonly key: string; readonly at: string }
  | { readonly kind: "system"; readonly messages: ReadonlyArray<ChatMessage> }
  | { readonly kind: "message"; readonly message: ChatMessage; readonly startsRun: boolean }
  /** fwai: a scheduled task's runs as one card, at its newest run (`message`). */
  | {
      readonly kind: "schedule";
      readonly message: ChatMessage;
      readonly startsRun: boolean;
      readonly card: ChatScheduleCard<ChatMessage>;
    }
  /** fwai: a scheduled run in place, folded to a line or in full, as its AI's owner chose. */
  | {
      readonly kind: "scheduleRun";
      readonly message: ChatMessage;
      readonly startsRun: boolean;
      readonly display: Exclude<ChatBotScheduleDisplay, "card">;
      readonly scheduleName: string;
    }
  | {
      readonly kind: "pending";
      readonly pending: RelayChatConversations.ChatPendingMessage;
      readonly startsRun: boolean;
    }
  | { readonly kind: "delivery"; readonly delivery: ChatBotDeliverySummary }
  /** fwai: AI requests a message woke that failed, or their retry, under that message. */
  | {
      readonly kind: "failures";
      readonly seq: number;
      readonly notices: ReadonlyArray<ChatBotFailureNotice>;
      readonly centered: boolean;
    }
  /** fwai: AIs whose request a message woke waits while they are offline, under that message. */
  | {
      readonly kind: "offline";
      readonly seq: number;
      readonly notices: ReadonlyArray<ChatBotOfflineNotice>;
      readonly centered: boolean;
    }
  /** fwai: messages this phone does not have and the relay no longer keeps. */
  | { readonly kind: "expired"; readonly key: string };

/**
 * Messages with a divider before each new day, runs of system messages as one row and, in a
 * group, each scheduled task's runs as one card, then AI work still in progress where replies will land, then
 * unsent messages, which continue the reader's run like sent ones would. While a search hit's
 * window is open, only its messages, every run apart: the newest ones and sends come back with it.
 */
export function rowsOf(
  timeline: RelayChatConversations.ChatTimelineState,
  deliveries: ReadonlyArray<ChatBotDeliverySummary>,
  selfId: string | null,
  failures: ReadonlyMap<number, ReadonlyArray<ChatBotFailureNotice>> = new Map(),
  offline: ReadonlyMap<number, ReadonlyArray<ChatBotOfflineNotice>> = new Map(),
  kind: ChatConversationKind = "dm",
  displayOf?: (botId: string) => ChatBotScheduleDisplay,
): ReadonlyArray<Row> {
  const messages = timeline.around?.messages ?? timeline.messages;
  const entries: ReadonlyArray<Row> = chatScheduleTimelineEntries(
    chatFoldScheduleRuns(messages, kind === "group" && timeline.around === null, displayOf),
  ).flatMap((entry): Array<Row> => {
    const seqs =
      entry.kind === "message" || entry.kind === "schedule" || entry.kind === "scheduleRun"
        ? entry.message.recalled === undefined
          ? [entry.message.seq]
          : []
        : entry.kind === "system"
          ? entry.messages.map((message) => message.seq)
          : [];
    const centered = entry.kind === "system";
    const after = seqs.flatMap((seq): Array<Row> => {
      const notices = failures.get(seq) ?? [];
      const waiting = offline.get(seq) ?? [];
      return [
        ...(notices.length === 0 ? [] : [{ kind: "failures" as const, seq, notices, centered }]),
        ...(waiting.length === 0
          ? []
          : [{ kind: "offline" as const, seq, notices: waiting, centered }]),
      ];
    });
    return [entry, ...after];
  });
  if (timeline.around !== null) return [...entries];
  const gaps = new Set(timeline.gapAt);
  const rows: Array<Row> = [];
  if (!timeline.hasOlder && timeline.expiredBefore !== null) {
    rows.push({ kind: "expired", key: "top" });
  }
  for (const entry of entries) {
    const first =
      entry.kind === "message" || entry.kind === "schedule" || entry.kind === "scheduleRun"
        ? entry.message.seq
        : entry.kind === "system"
          ? entry.messages[0]!.seq
          : undefined;
    if (first !== undefined && gaps.has(first)) rows.push({ kind: "expired", key: `${first}` });
    rows.push(entry);
  }
  if (gaps.has(timeline.syncedSeq + 1)) rows.push({ kind: "expired", key: "end" });
  for (const delivery of [...deliveries].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    rows.push({ kind: "delivery", delivery });
  }
  const pendingRuns = chatMessageRuns([
    ...(deliveries.length > 0 ? [] : messages.slice(-1)),
    ...timeline.pending.map((pending) => ({
      authorKind: "user" as const,
      authorId: selfId ?? "",
      createdAt: pending.createdAt,
    })),
  ]).slice(deliveries.length > 0 || messages.length === 0 ? 0 : 1);
  timeline.pending.forEach((pending, index) =>
    rows.push({ kind: "pending", pending, startsRun: pendingRuns[index] ?? true }),
  );
  return rows;
}

/** The row a jump to `seq` lands on: its own, or the card that holds it, resolved ones included. */
export function rowIndexOf(rows: ReadonlyArray<Row>, seq: number): number {
  return rows.findIndex((row) =>
    row.kind === "schedule"
      ? row.card.history.some((run) => run.seq === seq)
      : (row.kind === "message" || row.kind === "scheduleRun") && row.message.seq === seq,
  );
}
