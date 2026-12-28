// fwai: the message that tells the agent's window a top-level thread it opened has finished, as a
// delegated task's report does. It names the run and links the thread; the window reads the result.
import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type ThreadId,
} from "@t3tools/contracts";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";

import { isActiveRun } from "../orchestration-v2/CommandPolicy.ts";
import { wakeSourceFields } from "../orchestration-v2/fwai/fwaiFields.ts";
import { cancelledBeforeStart } from "../orchestration-v2/RestartBackgroundNote.ts";

/** The run whose end is the thread's; null while a turn runs or is queued. */
export const lastFinishedRun = (
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null =>
  runs.some((run) => run.status === "queued" || isActiveRun(run))
    ? null
    : (runs.findLast((run) => run.status !== "rolled_back" && !cancelledBeforeStart(run)) ?? null);

const openedThreadDoneText = (input: {
  readonly threadId: string;
  readonly status: string;
  readonly link: string;
}) =>
  agentFacingMcpText(
    `The thread you opened for your user, ${input.link}, ended its turn: ${input.status}. Read its result with t3_thread_read threadId ${input.threadId}, check it against what they asked for, and report here, or send it what is missing with t3_thread_send.`,
  );

/** One per run, by its id: a repeat after a restart changes nothing. */
const openedThreadDone = (input: {
  readonly windowId: ThreadId;
  readonly run: Pick<OrchestrationV2Run, "id" | "threadId" | "status">;
  readonly link: string;
  readonly title: string;
}) => {
  const { windowId, run, link } = input;
  const label = reportLabel(input.title);
  const key = `personal-agent:opened-thread-done:${run.id}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(key),
    messageId: MessageId.make(key),
    threadId: windowId,
    text: openedThreadDoneText({ threadId: run.threadId, status: run.status, link }),
    attachments: [],
    notification: {
      source: { kind: "system" },
      outcome:
        run.status === "completed" ? "completed" : run.status === "failed" ? "failed" : "cancelled",
      summary: `Thread${label === undefined ? "" : ` "${label}"`} ${run.status}`,
    },
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  } satisfies OrchestrationV2ServerCommand;
};

/**
 * The window's report of `run`, as the window's turn that opened the thread: its account and, when
 * that turn is the owner's own, its client, so a chat send from the report still reaches them.
 * None when that turn is unknown, or `run` was a schedule's or another account's.
 */
export const openedThreadReport = (input: {
  readonly windowId: ThreadId;
  readonly opener: OrchestrationV2Run | undefined;
  readonly run: OrchestrationV2Run;
  readonly link: string;
  readonly title: string;
}) => {
  const { opener, run } = input;
  if (
    opener === undefined ||
    run.unattended === true ||
    run.actingAccountId !== undefined ||
    run.originBotDeliveryId !== undefined
  ) {
    return null;
  }
  return { ...openedThreadDone(input), ...wakeSourceFields(opener) };
};
