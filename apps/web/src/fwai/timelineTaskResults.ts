// fwai: the web timeline's side of the Bot window keeping every task's result in view.
import {
  isFwaiBotTaskDone,
  selectFwaiTaskResultIds,
  type FwaiTaskResultEntry,
} from "@t3tools/client-runtime/fwai/bot-task-results";

import type { TimelineEntry } from "../session-logic";

const NONE: ReadonlySet<string> = new Set();

function isBotTaskDoneEntry(entry: TimelineEntry): boolean {
  return (
    entry.kind === "work" &&
    entry.entry.itemType === "notification" &&
    isFwaiBotTaskDone(entry.entry.projectedItem?.item)
  );
}

function taskResultEntry(entry: TimelineEntry): FwaiTaskResultEntry | null {
  if (entry.kind === "message") {
    const { message } = entry;
    const runId = message.runId ?? null;
    if (message.role !== "assistant") return { kind: "other", runId };
    if (!/\S/.test(message.text)) return null;
    const item =
      entry.projectedItem?.item.type === "assistant_message" ? entry.projectedItem.item : undefined;
    return {
      kind: "assistant",
      id: entry.id,
      runId,
      text: message.text,
      phase: item?.phase,
      delivery: item?.delivery,
    };
  }
  if (entry.kind === "work") {
    const runId = entry.entry.runId ?? null;
    if (entry.entry.itemType === "notification") {
      return { kind: isBotTaskDoneEntry(entry) ? "task-done" : "other", runId };
    }
    return { kind: entry.entry.itemType === "reasoning" ? "reasoning" : "work", runId };
  }
  if (entry.kind === "event" && entry.projectedItem.item.type === "subagent") {
    return { kind: "task-row", runId: entry.projectedItem.item.runId ?? null };
  }
  return { kind: "work", runId: null };
}

/** The timeline's task results to keep visible; nothing outside the Bot window. */
export function fwaiTimelineTaskResultIds(
  entries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<string> {
  if (!entries.some(isBotTaskDoneEntry)) return NONE;
  return selectFwaiTaskResultIds(
    entries.flatMap((entry) => {
      const mapped = taskResultEntry(entry);
      return mapped === null ? [] : [mapped];
    }),
  );
}
