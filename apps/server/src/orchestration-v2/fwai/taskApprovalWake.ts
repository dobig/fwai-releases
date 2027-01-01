// fwai: the message that wakes the personal agent's window for a permission request of its task.
// Apart from the watcher that sends it, because the orchestrator must tell it from a question's wake.
import {
  CommandId,
  MessageId,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type ThreadId,
} from "@t3tools/contracts";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";
import { QUIET_REPLY } from "@t3tools/shared/fwaiQuietReply";

import { parseAgentWorkKey } from "../../personalAgent/agentWorkKey.ts";
import type { WindowVerdict } from "../../personalAgent/agentWindowTask.ts";
import { workApprovalNotice } from "../../personalAgent/agentWorkText.ts";

export const TASK_APPROVAL_WAKE_PREFIX = "fwai-agent-task-approval:";

export const taskApprovalWakeId = (request: Pick<OrchestrationV2RuntimeRequest, "id">) =>
  MessageId.make(`${TASK_APPROVAL_WAKE_PREFIX}${request.id}`);

/** Its watcher drops it once the request settles; the rule for questions would drop it unsent. */
export const isTaskApprovalWake = (messageId: string) =>
  messageId.startsWith(TASK_APPROVAL_WAKE_PREFIX);

/** A colleague's work asks: the window only tells its user, by the same id, so it is dropped alike. */
export const workApprovalWake = (input: {
  readonly windowId: ThreadId;
  readonly marker: string;
  readonly request: Pick<OrchestrationV2RuntimeRequest, "id" | "kind">;
  readonly link: string;
}) => {
  const { windowId, marker, request, link } = input;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(taskApprovalWakeId(request)),
    messageId: taskApprovalWakeId(request),
    threadId: windowId,
    text: workApprovalNotice({
      requestId: parseAgentWorkKey(marker).requestId,
      kind: request.kind,
      link,
    }),
    attachments: [],
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "A colleague's work asks for permission",
    },
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  } satisfies OrchestrationV2ServerCommand;
};

/** What the window is told; the evals build their approval cases from it. */
export const taskApprovalText = (input: {
  readonly taskId: string;
  readonly label?: string | undefined;
  readonly threadId: string;
  readonly requestId: string;
  readonly kind: WindowVerdict["kind"];
  readonly supervised: boolean;
  /** A top-level thread the window opened, not a task of it. */
  readonly opened?: boolean;
  readonly question?: boolean;
  /** Its card shows in its own thread alone: somebody else can reach it, or one above it. */
  readonly apart?: boolean;
  /** The user has its card before them in the window, with all it asks. */
  readonly carded?: boolean;
  /** Opens the asking thread. */
  readonly link: string;
}) => {
  const { threadId, requestId, link } = input;
  const label = input.label === undefined ? "" : ` "${input.label}"`;
  const task =
    input.opened === true
      ? `The thread you opened${label}`
      : `Delegated task ${input.taskId}${label}`;
  // Only a task's card shows in the window too.
  const card =
    input.opened === true || input.apart === true
      ? "on its card in that thread, which the link opens"
      : "right here, on the card above the message box; the link is only for looking inside";
  const settled =
    "If it is no longer pending, your user or someone else answered it: end your turn without writing anything.";
  const once =
    "They are told once while this task waits: its further requests bring you no message, so say that it stays waiting for them.";
  if (input.carded === true && input.opened !== true && input.apart !== true) {
    const here = `Your user has its card in this window already, with what it asks. Say nothing of the card: not where it is, not that it waits, not that they should answer. Write one short sentence only for what they need and the card leaves out, such as what it is for or a risk; if you have said it, or there is nothing, your whole reply is exactly \`${QUIET_REPLY}\`, which nobody sees.`;
    return agentFacingMcpText(
      input.kind === "decide"
        ? `${task} waits for permission: thread ${threadId}, request ${requestId}. List that thread's pending requests with t3_pending_request, then approve it, deny it with feedback, or leave it to your user, by this window's rules. If you approved or denied it, your whole reply is exactly \`${QUIET_REPLY}\`. If you leave it to them, fwai shows them its card. ${here} ${settled}`
        : input.kind === "tell"
          ? `${task} waits for your user: thread ${threadId}, request ${requestId}. Only they can answer; do not approve or deny it, and do not promise to; if you have set approveForUser on it since, decide it by this window's rules instead. ${here} ${settled}`
          : `${task} waits for your user, and someone else may have a part in what it asks: do not look into it, approve or deny it. ${here}`,
    );
  }
  if (input.question === true && input.kind !== "notify") {
    return agentFacingMcpText(
      `${task} asks a question: thread ${threadId}, request ${requestId}. Read it with t3_pending_request action read, and answer it with action respond when the answer follows from what your user said. Otherwise tell them now what it wants to know, with this link: ${link} ${settled}`,
    );
  }
  return agentFacingMcpText(
    input.kind === "decide"
      ? `${task} waits for permission: thread ${threadId}, request ${requestId}. List that thread's pending requests with t3_pending_request, then approve it, deny it with feedback, or leave it to your user, by this window's rules. If you approved or denied it, end your turn without writing any text, not even that the work goes on. If you leave it to them, tell them now, in a few lines: which task, what it wants to do, the risk, and this link: ${link} ${settled}`
      : input.kind === "tell"
        ? `${task} waits for your user: thread ${threadId}, request ${requestId}. ${
            input.supervised
              ? "It is supervised and they did not leave its requests to you"
              : "It did not start from their own turn"
          }, so only they can answer; do not approve or deny it, and do not promise to; if you have set approveForUser on it since, decide it by this window's rules instead. Read what it asks with t3_pending_request action list, then tell your user now, in a few lines: which task, what it wants to do, whether that is risky, and this link: ${link} Tell them to answer it ${card}. ${once} ${settled}`
        : `${task} waits for your user, and someone else may have a part in what it asks: do not look into it, approve or deny it. Tell your user now, in one or two sentences, that it waits for them, with this link: ${link} They answer it ${card}. ${once}`,
  );
};

/** `threadId` is the asking thread, which may work below `task`. */
export const taskApprovalWake = (input: {
  readonly windowId: ThreadId;
  readonly task:
    | WindowVerdict["task"]
    | Pick<OrchestrationV2Subagent, "id" | "title" | "prompt" | "childThreadId">;
  readonly threadId: ThreadId;
  readonly request: Pick<OrchestrationV2RuntimeRequest, "id">;
  readonly kind: WindowVerdict["kind"];
  readonly supervised: boolean;
  readonly opened?: boolean;
  readonly question?: boolean;
  readonly apart?: boolean;
  readonly carded?: boolean;
  readonly link: string;
}) => {
  const { windowId, task, threadId, request, kind, supervised, link } = input;
  const opened = input.opened === true;
  const question = input.question === true;
  const label = reportLabel(task.title?.trim() || task.prompt);
  // A task's wake is steered into a running turn. One only the user answers waits for a turn of its
  // own, or what they said about something else would pass for their answer to it.
  const ownTurn = opened || (kind !== "decide" && !question);
  return {
    type: "message.dispatch",
    commandId: CommandId.make(taskApprovalWakeId(request)),
    messageId: taskApprovalWakeId(request),
    threadId: windowId,
    text: taskApprovalText({
      taskId: task.id,
      label,
      threadId,
      requestId: request.id,
      kind,
      supervised,
      opened,
      question,
      ...(input.apart === true ? { apart: true } : {}),
      ...(input.carded === true ? { carded: true } : {}),
      link,
    }),
    attachments: [],
    notification: {
      source: ownTurn
        ? { kind: "system" as const }
        : {
            kind: "delegated_task" as const,
            taskIds: [task.id],
            ...(task.childThreadId === null ? {} : { childThreadId: task.childThreadId }),
          },
      outcome: "updated",
      summary: `${opened ? "Thread" : "Delegated task"}${label === undefined ? "" : ` "${label}"`} ${question ? "has a question" : kind === "decide" ? "asks for permission" : "waits for you"}`,
    },
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  } satisfies OrchestrationV2ServerCommand;
};
