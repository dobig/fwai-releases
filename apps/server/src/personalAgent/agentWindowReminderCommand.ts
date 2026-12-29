import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";
import * as Duration from "effect/Duration";

import { isNativeMaintenanceCommand } from "../orchestration-v2/CommandPolicy.ts";
import { isAgentWindowThreadId } from "./personalAgentPolicy.ts";

/** How long a reply the user started may run in the agent's window before it is reminded. */
export const AGENT_WINDOW_REMINDER_AFTER = Duration.seconds(30);

const REMINDER_ID_PREFIX = "fwai-agent-window-reminder:";

/** Work a steered message can join: the agent reads it with the result, before it writes on. */
export const TOOL_ITEMS: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
]);

export const AGENT_WINDOW_REMINDER_SUMMARY = "Reminded the agent to hand longer work to a task";

export const AGENT_WINDOW_REMINDER_TEXT = agentFacingMcpText(
  [
    "[fwai: this reminder comes from fwai, not from the user.]",
    'This reply has been running for 30 seconds and the user cannot use this window until it ends. Hand what is left to a background task now: start it with `delegate_task` (`mode:"async"`), tell the user in one sentence what you started, and end your turn. Finish here instead only when what is left is one quick step, such as your final answer. If that answer is already written, end your turn without writing anything more: nothing about this reminder, and not that nothing is left.',
    "If `delegate_task`'s schema is not loaded yet, load it first (with ToolSearch where you have it). Do not use a native subagent tool instead.",
  ].join("\n"),
);

type MessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;

/** Only the server sends one: clients choose their message ids, but not this provenance. */
export const isAgentWindowReminder = (
  command: Pick<
    MessageDispatchCommand,
    "threadId" | "messageId" | "createdBy" | "creationSource" | "notification"
  >,
) =>
  isAgentWindowThreadId(command.threadId) &&
  command.createdBy === "agent" &&
  command.creationSource === "server" &&
  command.notification?.source.kind === "system" &&
  command.messageId.startsWith(REMINDER_ID_PREFIX);

export const reminderMessageId = (runId: RunId) => MessageId.make(`${REMINDER_ID_PREFIX}${runId}`);

/** The reply a reminder was sent for. */
export const reminderRunId = (messageId: MessageId): RunId | undefined =>
  messageId.startsWith(REMINDER_ID_PREFIX)
    ? RunId.make(messageId.slice(REMINDER_ID_PREFIX.length))
    : undefined;

/**
 * The reminder for `runId`; its ids are the run's, so a run gets at most one. Notifications are
 * queued messages; the orchestrator steers this one into the running reply or drops it.
 */
export const reminderCommand = (threadId: ThreadId, runId: RunId) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`${REMINDER_ID_PREFIX}${runId}`),
    messageId: reminderMessageId(runId),
    threadId,
    text: AGENT_WINDOW_REMINDER_TEXT,
    attachments: [],
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: AGENT_WINDOW_REMINDER_SUMMARY,
    },
    createdBy: "agent",
    creationSource: "server",
    dispatchMode: { type: "queue_after_active" },
  }) satisfies OrchestrationV2Command;

export type ReminderMessage = Pick<
  OrchestrationV2ConversationMessage,
  | "text"
  | "attachments"
  | "createdBy"
  | "notification"
  | "delegatedCompletion"
  | "scheduledTaskId"
  | "senderThreadId"
  | "linkedSender"
>;

/** What the user wrote themselves: no report, schedule, other thread's or link's message. */
export const isUsersOwnMessage = (message: ReminderMessage) =>
  message.createdBy === "user" &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined;

/**
 * A reply the user's own message started in the agent's window, not one a task report, a
 * scheduled task, another agent or a continuation after a restart started, nor a native
 * maintenance command such as `/compact`, which cannot be steered.
 */
export const remindsRun = (
  run: Pick<
    OrchestrationV2Run,
    | "threadId"
    | "restartContinuationOfRunId"
    | "manualContinuationOfRunId"
    | "usageLimitContinuationOfRunId"
  >,
  message: ReminderMessage | undefined,
): boolean =>
  isAgentWindowThreadId(run.threadId) &&
  run.restartContinuationOfRunId === undefined &&
  run.manualContinuationOfRunId === undefined &&
  run.usageLimitContinuationOfRunId === undefined &&
  message !== undefined &&
  isUsersOwnMessage(message) &&
  !isNativeMaintenanceCommand(message);
