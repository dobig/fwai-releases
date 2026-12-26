import {
  CHAT_BOT_BACKGROUND_NOTE_MAX_LENGTH,
  type ChatBotDeliveryBackground,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import {
  delegatedTaskProgress,
  subagentHoldsCompletion,
} from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { cleanForGroup } from "./chatBotFailure.ts";

// fwai: a group request's own work in its side chat, which a later request may share. Its runs
// carry its delivery id (its turns, their continuations, task completions and the background
// wakes the environment hands it), and its work is what those runs started: nothing else counts.

/** The first report on work still running in the background, then one every two hours. */
const REPORT_FIRST_MS = 30 * 60 * 1000;
const REPORT_EVERY_MS = 2 * 60 * 60 * 1000;

export interface DeliveryWorkRecords {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "runId" | "notification" | "createdBy">
  >;
  readonly subagents: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadProjection["subagents"][number],
      "status" | "completionDelivery" | "runId" | "title" | "prompt"
    >
  >;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks">
  >;
}

/**
 * `working`: a turn of its runs or is queued; `background`: none is, but work they started goes
 * on; `settled`: its answer is `resultRun`'s. `notes` say what the background work does.
 */
export type DeliveryWork =
  | { readonly state: "working" }
  | {
      readonly state: "background";
      readonly resultRun: OrchestrationV2Run;
      readonly notes: ReadonlyArray<string>;
    }
  | { readonly state: "settled"; readonly resultRun: OrchestrationV2Run | undefined };

export function deliveryWork(records: DeliveryWorkRecords, deliveryId: string): DeliveryWork {
  const runs = records.runs.filter((run) => run.botDeliveryId === deliveryId);
  const ids = new Set(runs.map((run) => run.id));
  const own = (runId: string | null | undefined) => runId != null && ids.has(runId as never);
  const tasks = records.providerThreads.flatMap((thread) =>
    (thread.pendingBackgroundTasks ?? []).filter((task) => own(task.runId)),
  );
  const subagents = records.subagents.filter((task) => own(task.runId));
  const progress = delegatedTaskProgress({
    runs,
    messages: records.messages.filter((message) => own(message.runId)),
    subagents,
    providerThreads: [{ pendingBackgroundTasks: tasks }],
  });
  if (progress.state === "working") {
    // A thread rolled back past its runs, with nothing left running, has no answer to wait for.
    return progress.resultRun === undefined && runs.every((run) => !isOpenStatus(run.status))
      ? { state: "settled", resultRun: undefined }
      : { state: "working" };
  }
  if (progress.state === "result_available" || progress.resultRun === undefined) {
    return { state: "settled", resultRun: progress.resultRun };
  }
  const notes = [
    ...tasks
      .filter((task) => backgroundWorkHoldsCompletion([task]))
      .map((task) => task.description ?? ""),
    ...subagents
      .filter(subagentHoldsCompletion)
      .map((task) => task.title ?? task.prompt.split("\n")[0] ?? ""),
  ];
  return { state: "background", resultRun: progress.resultRun, notes };
}

const isOpenStatus = (status: OrchestrationV2Run["status"]) =>
  !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);

/**
 * What the group reads of the background work: the first one's own description, cleaned of
 * paths and secrets and cut short (never its command), with how many there are.
 */
export function backgroundOf(
  since: string,
  notes: ReadonlyArray<string>,
): ChatBotDeliveryBackground {
  const first = notes.find((note) => note.trim().length > 0);
  const note = first === undefined ? undefined : cleanForGroup(first, BACKGROUND_NOTE_LENGTH);
  return {
    since,
    ...(note === undefined ? {} : { note }),
    ...(notes.length === 0 ? {} : { tasks: notes.length }),
  };
}

/** Short of the relay's cap, so a note and its count fit a status line. */
const BACKGROUND_NOTE_LENGTH = Math.min(80, CHAT_BOT_BACKGROUND_NOTE_MAX_LENGTH);

/** The progress message's key for one of its turns: the run's place in its thread. */
export const progressRoundOf = (run: Pick<OrchestrationV2Run, "ordinal">) => `r${run.ordinal}`;

/** The first report, half an hour into the background. */
export function firstReportAt(sinceMs: number): number {
  return sinceMs + REPORT_FIRST_MS;
}

/** After a report at (or skipped at) `nowMs`, the next one; missed ones are not made up. */
export function nextReportAt(nowMs: number): number {
  return nowMs + REPORT_EVERY_MS;
}

/**
 * The turn a due report starts in the request's side chat. It reads how the work goes and says
 * so in a line or two, which goes to the group as progress; it must not touch that work.
 */
export const BACKGROUND_REPORT_PROMPT = `[Scheduled check-in on this group chat request; not a new request]
The work you left running for this request is still going. Do not start, restart, stop, cancel or run again any background command, monitor or delegated task, and do not start new work. Only look at how the work already running is going (its output, logs or task status). Then end this turn with one or two plain sentences for the group: where it is now, and what it waits on or is stuck on, if anything. That text is posted to the group.`;
