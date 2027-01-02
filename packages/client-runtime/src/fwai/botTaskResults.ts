// fwai: the fwai Bot window keeps every task's result in view. Its tasks finish one at a
// time and each wakes it to report; upstream folds such a wake into the turn that launched the
// task and keeps only that turn's last reply, so earlier results went into "Worked for…".
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { selectRetainedTurnFoldAssistantIds, type TurnFoldReplyEntry } from "../turnFoldReplies.ts";
import type { ThreadFeedEntry } from "../work-log/threadFeed.ts";
import { isPersonalAgentWindowThreadId } from "./personalAgentThreads.ts";

/** A wake in the Bot window keeps its own turn instead of joining the one that launched its tasks. */
export function fwaiWakeKeepsOwnTurn(item: Pick<OrchestrationV2TurnItem, "threadId">): boolean {
  return isPersonalAgentWindowThreadId(item.threadId);
}

/** A Bot window notice that one or more of its tasks finished. */
export function isFwaiBotTaskDone(item: OrchestrationV2TurnItem | undefined): boolean {
  return (
    item?.type === "notification" &&
    (item.source.kind === "delegated_task" || item.source.kind === "subagent") &&
    item.outcome !== "updated" &&
    item.outcome !== "unknown" &&
    isPersonalAgentWindowThreadId(item.threadId)
  );
}

type Reply = Extract<TurnFoldReplyEntry, { readonly kind: "assistant" }>;

/** A thread's entries in order, reduced to what decides which task results stay visible. */
export type FwaiTaskResultEntry = { readonly runId: string | null } & (
  | Reply
  | { readonly kind: "task-done" }
  | { readonly kind: "reasoning" }
  /** A task's own row, which can land after the reply its notice follows. */
  | { readonly kind: "task-row" }
  | { readonly kind: "work" }
  /** A prompt, a steer or another notice: a look-back stops here. */
  | { readonly kind: "other" }
);

const NONE: ReadonlySet<string> = new Set();

function isResult(entry: FwaiTaskResultEntry): entry is Reply & { readonly runId: string | null } {
  return entry.kind === "assistant" && entry.phase !== "commentary" && entry.delivery !== "async";
}

function replyBeforeNotice(
  entries: ReadonlyArray<FwaiTaskResultEntry>,
  index: number,
): FwaiTaskResultEntry | undefined {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const { kind } = entries[cursor]!;
    if (kind !== "reasoning" && kind !== "task-row") return entries[cursor];
  }
  return undefined;
}

function followedByWork(entries: ReadonlyArray<FwaiTaskResultEntry>, index: number): boolean {
  for (let cursor = index + 1; cursor < entries.length; cursor += 1) {
    const { kind } = entries[cursor]!;
    if (kind !== "reasoning") return kind === "work" || kind === "task-row";
  }
  return false;
}

/**
 * Replies the Bot window keeps visible besides each turn's last one: the reply a finished task's
 * notice landed after, of any length, and in a turn a finished task started, an answer followed by
 * more tool calls that upstream's wake rule counts as an answer rather than narration.
 */
export function selectFwaiTaskResultIds(
  entries: ReadonlyArray<FwaiTaskResultEntry>,
): ReadonlySet<string> {
  const retained = new Set<string>();
  const seenRuns = new Set<string>();
  const taskRuns = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (entry.runId !== null && !seenRuns.has(entry.runId)) {
      seenRuns.add(entry.runId);
      if (entry.kind === "task-done") taskRuns.add(entry.runId);
    }
    if (entry.kind === "task-done") {
      const before = replyBeforeNotice(entries, index);
      if (before !== undefined && isResult(before)) retained.add(before.id);
    } else if (
      isResult(entry) &&
      entry.runId !== null &&
      taskRuns.has(entry.runId) &&
      followedByWork(entries, index) &&
      selectRetainedTurnFoldAssistantIds([entry, { kind: "wake" }]).has(entry.id)
    ) {
      retained.add(entry.id);
    }
  }
  return retained;
}

function feedEntryTaskResultEntries(entry: ThreadFeedEntry): FwaiTaskResultEntry[] {
  if (entry.type === "message") {
    const { message } = entry;
    const runId = message.runId ?? null;
    if (message.role !== "assistant") return [{ kind: "other", runId }];
    if (!/\S/.test(message.text)) return [];
    const item =
      message.projectedItem?.item.type === "assistant_message"
        ? message.projectedItem.item
        : undefined;
    return [
      {
        kind: "assistant",
        id: entry.id,
        runId,
        text: message.text,
        phase: item?.phase,
        delivery: item?.delivery,
      },
    ];
  }
  if (entry.type !== "activity-group") return [{ kind: "work", runId: null }];
  return entry.activities.map((activity): FwaiTaskResultEntry => {
    const { item } = activity.projectedItem;
    const runId = entry.runId ?? null;
    if (item.type === "notification") {
      return { kind: isFwaiBotTaskDone(item) ? "task-done" : "other", runId };
    }
    if (item.type === "subagent") return { kind: "task-row", runId };
    return { kind: activity.workEntry.itemType === "reasoning" ? "reasoning" : "work", runId };
  });
}

/**
 * The mobile feed's task results to keep visible in one run. Its group leaves out the prompt and
 * steers the web timeline sees, so they come back here as look-back stops.
 */
export function fwaiFeedTaskResultIds(group: {
  readonly entries: ReadonlyArray<ThreadFeedEntry>;
  readonly steerSegments: ReadonlyArray<{ readonly startIndex: number }>;
  readonly startBoundary: string | null;
}): ReadonlySet<string> {
  const { entries } = group;
  const hasTaskDone = entries.some(
    (entry) =>
      entry.type === "activity-group" &&
      entry.activities.some((activity) => isFwaiBotTaskDone(activity.projectedItem.item)),
  );
  if (!hasTaskDone) return NONE;
  const steers = new Set(group.steerSegments.map((segment) => segment.startIndex));
  const mapped: FwaiTaskResultEntry[] = [];
  if (group.startBoundary !== null) {
    const first = entries[0];
    const runId = first?.type === "message" ? first.message.runId : first?.runId;
    mapped.push({ kind: "other", runId: runId ?? null });
  }
  for (const [index, entry] of entries.entries()) {
    if (steers.has(index)) mapped.push({ kind: "other", runId: null });
    mapped.push(...feedEntryTaskResultEntries(entry));
  }
  return selectFwaiTaskResultIds(mapped);
}
