import {
  FwaiClientActionError,
  FwaiGroupAiToolInput,
  FwaiGroupAiToolResult,
  FwaiGroupSchedulesToolInput,
  FwaiGroupSchedulesToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

import * as ChatBotBindings from "../../../chatBot/ChatBotBindings.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

// fwai: the owner's group AIs and the group scheduled tasks, for agents. Owner only:
// collaboratorGate refuses them to other accounts' runs, and they are off the group chat list.

export const FWAI_GROUP_AI_TOOL = "fwai_group_ai";
export const FWAI_GROUP_SCHEDULES_TOOL = "fwai_group_schedules";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ChatBotBindings.ChatBotBindings,
  FwaiClientActions.FwaiClientActions,
  SecureRandom.SecureRandom,
  OrchestratorMcpService.OrchestratorMcpService,
];
const failure = Schema.Union([FwaiClientActionError, OrchestratorMcpFailure]);

const GroupAiTool = Tool.make(FWAI_GROUP_AI_TOOL, {
  description:
    "The owner's group chat AIs: threads of this environment that act as an AI member of a group (changes the AI in its group, not this thread). list: each AI with its status, pause reason, policy and the requests this environment holds (queued, running, waiting for the owner); when the user's app started this run, `relay` adds each group as the relay has it, with requests still queued there and failed ones (`failedDeliveries`) for retry_delivery. bind: make a thread a group's AI (`conversationId`, `name`, and `threadId` of an existing thread or `projectId` for a new one; optional `policy`, `instructions`, `instructionsPublic`). unbind: take the AI (`botId`) out of its group; its thread stays. update: change `name`, `instructions`, `instructionsPublic` or `policy` fields (who may @ it, runtimeModeCeiling, fullAccess, allowSchedules, concurrentDeliveries, scheduleDisplay); absent fields stay. pause / resume: stop or restart taking group requests (an `invalid` AI, whose thread went away, is bound again instead). open_delivery: the thread a request (`deliveryId`) ran in, to read with the thread tools. cancel_delivery / retry_delivery: stop a request, or run a failed one again. stop_chain: cancel what a chain of AIs (`chainId`) has not finished. approve / deny: answer the approval a group request waits on, as the owner (`requestId` when it waits on more than one; `feedback` with deny, where the approval takes it). approve_for_run: approve it and every other approval of the same kind in that request, now and until it ends. update, pause, resume, cancel_delivery, retry_delivery and stop_chain run in the app the user sent this message from, with their account; they fail when this run was not started from an app or that app is gone.",
  parameters: FwaiGroupAiToolInput,
  success: FwaiGroupAiToolResult,
  failure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Group chat AIs")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const GroupSchedulesTool = Tool.make(FWAI_GROUP_SCHEDULES_TOOL, {
  description:
    "Scheduled tasks in group chats, as the group sees them (changes the task in its group, not this thread). list: each group's tasks (`conversationId`, or every group an AI of this environment is in); `confirmedAt` null means it waits for a group owner or admin to confirm it and never runs until then. set_enabled: turn a task (`botId`, `scheduleId`) off or on with `enabled`. confirm: as a group owner or admin, confirm a task as listed (`updatedAt` from list). delete: remove a task. edit: change the `prompt`, `title` or `schedule` of a task (`scheduleId`) of an AI on this environment, here on this environment as schedule_task does; the group's owner or an admin must confirm it again before it runs. Every other action runs in the app the user sent this message from, with their account, and fails when this run was not started from an app or that app is gone.",
  parameters: FwaiGroupSchedulesToolInput,
  success: FwaiGroupSchedulesToolResult,
  failure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Group chat scheduled tasks")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const GroupAiToolkit = Toolkit.make(GroupAiTool, GroupSchedulesTool);
