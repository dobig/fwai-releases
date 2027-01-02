import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import {
  OrchestratorMcpScheduleTaskResult,
  OrchestratorMcpUpdateScheduledTaskInput,
} from "../orchestratorMcp.ts";
import { RuntimeMode } from "../providerPolicy.ts";
import { ChatConversationId, ChatUserId } from "./chat.ts";
import {
  ChatBot,
  ChatBotChainId,
  ChatBotConcurrentDeliveries,
  ChatBotDeliveryId,
  ChatBotDeliverySummary,
  ChatBotId,
  ChatBotInstructions,
  ChatBotMentionPolicy,
  ChatBotName,
  ChatBotSchedule,
  ChatBotScheduleDisplay,
  ChatBotScheduleId,
  ChatBotTrigger,
  ChatBotPolicy,
  chatBotConcurrentDeliveriesFields,
} from "./chatBots.ts";

// fwai: the `fwai_group_ai` and `fwai_group_schedules` MCP tools, and the `group_ai` client action
// they use for what only the owner's account on the relay may do.

/** A group as the client's account reads it from the relay. */
export const FwaiGroupAiGroupView = Schema.Struct({
  conversationId: ChatConversationId,
  /** Removed ones too, so old replies keep their names. */
  bots: Schema.Array(ChatBot),
  /** Not finished yet. */
  deliveries: Schema.Array(ChatBotDeliverySummary),
  /** Failed and not retried, until they expire. */
  failedDeliveries: Schema.Array(ChatBotDeliverySummary),
  /** `confirmedAt` null: waiting for a group owner or admin to confirm it. */
  schedules: Schema.Array(ChatBotSchedule),
  /** This group could not be read (left, removed, or the account changed); the lists are empty. */
  error: Schema.optional(Schema.String),
});
export type FwaiGroupAiGroupView = typeof FwaiGroupAiGroupView.Type;

/** The policy fields `update` and `bind` take; absent ones keep the AI's current value. */
export const FwaiGroupAiPolicyInput = Schema.Struct({
  mentionPolicy: Schema.optional(ChatBotMentionPolicy).annotate({
    description:
      "Who may @ it: `all_members`, `org_members_only`, or `selected` (the owner plus `selectedUserIds`).",
  }),
  selectedUserIds: Schema.optional(Schema.Array(ChatUserId).check(Schema.isMaxLength(200))),
  runtimeModeCeiling: Schema.optional(Schema.NullOr(RuntimeMode)).annotate({
    description: "Caps the thread's runtime mode for group runs; null keeps the thread's own.",
  }),
  fullAccess: Schema.optional(Schema.Boolean).annotate({
    description:
      "Group runs work in full access and call tools outside the group list without asking the owner.",
  }),
  allowSchedules: Schema.optional(Schema.Boolean).annotate({
    description: "Group members may make scheduled tasks for it.",
  }),
  concurrentDeliveries: Schema.optional(ChatBotConcurrentDeliveries).annotate({
    description: "Requests it runs at once.",
  }),
  scheduleDisplay: Schema.optional(ChatBotScheduleDisplay).annotate({
    description:
      "How the group shows its scheduled task runs: `card` (one card per task), `inline` (each run in place as one line that expands) or `full` (each run as a message).",
  }),
});
export type FwaiGroupAiPolicyInput = typeof FwaiGroupAiPolicyInput.Type;

/** The change as the client gets it, which an older one decodes too: see `ChatBotPolicy`. */
export const FwaiGroupAiPolicyChange = Schema.Struct({
  ...FwaiGroupAiPolicyInput.fields,
  concurrentDeliveries: ChatBotPolicy.fields.concurrentDeliveries,
  maxConcurrentDeliveries: ChatBotPolicy.fields.maxConcurrentDeliveries,
});
export type FwaiGroupAiPolicyChange = typeof FwaiGroupAiPolicyChange.Type;

export const fwaiGroupAiPolicyChange = (input: FwaiGroupAiPolicyInput): FwaiGroupAiPolicyChange => {
  const { concurrentDeliveries, ...rest } = input;
  return concurrentDeliveries === undefined
    ? rest
    : { ...rest, ...chatBotConcurrentDeliveriesFields(concurrentDeliveries) };
};

/**
 * `change` set on `base`. An older environment changes `concurrentDeliveries` alone, which then is
 * the number in effect.
 */
export const mergedChatBotPolicy = (
  base: ChatBotPolicy,
  change: FwaiGroupAiPolicyChange,
): ChatBotPolicy => {
  const next = { ...base };
  if (change.concurrentDeliveries !== undefined) {
    Object.assign(next, { maxConcurrentDeliveries: change.concurrentDeliveries });
  }
  for (const [key, value] of Object.entries(change)) {
    if (value !== undefined) Object.assign(next, { [key]: value });
  }
  return next;
};

/** What the client asks the relay for with its own account, as its chat screens do. */
export const FwaiClientGroupAiOperation = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("read"),
    conversationIds: Schema.Array(ChatConversationId).check(Schema.isMaxLength(50)),
  }),
  Schema.Struct({
    op: Schema.Literal("update_bot"),
    conversationId: ChatConversationId,
    botId: ChatBotId,
    change: Schema.Struct({
      paused: Schema.optionalKey(Schema.Boolean),
      name: Schema.optionalKey(ChatBotName),
      /** Merged by the client onto the AI's policy as it reads it from the relay just before. */
      policy: Schema.optionalKey(FwaiGroupAiPolicyChange),
      instructions: Schema.optionalKey(ChatBotInstructions),
      instructionsPublic: Schema.optionalKey(Schema.Boolean),
    }),
  }),
  Schema.Struct({
    op: Schema.Literals(["cancel_delivery", "retry_delivery"]),
    conversationId: ChatConversationId,
    deliveryId: ChatBotDeliveryId,
  }),
  Schema.Struct({
    op: Schema.Literal("stop_chain"),
    conversationId: ChatConversationId,
    chainId: ChatBotChainId,
  }),
  Schema.Struct({
    op: Schema.Literal("schedule_enabled"),
    conversationId: ChatConversationId,
    botId: ChatBotId,
    scheduleId: ChatBotScheduleId,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("schedule_confirm"),
    conversationId: ChatConversationId,
    botId: ChatBotId,
    scheduleId: ChatBotScheduleId,
    updatedAt: IsoDateTime,
  }),
  Schema.Struct({
    op: Schema.Literal("schedule_delete"),
    conversationId: ChatConversationId,
    botId: ChatBotId,
    scheduleId: ChatBotScheduleId,
  }),
]);
export type FwaiClientGroupAiOperation = typeof FwaiClientGroupAiOperation.Type;

// `fwai_group_ai`.

const FWAI_GROUP_AI_ACTIONS = [
  "list",
  "bind",
  "unbind",
  "update",
  "pause",
  "resume",
  "open_delivery",
  "cancel_delivery",
  "retry_delivery",
  "stop_chain",
  "approve",
  "approve_for_run",
  "deny",
] as const;

export const FwaiGroupAiToolInput = Schema.Struct({
  action: Schema.Literals(FWAI_GROUP_AI_ACTIONS),
  botId: Schema.optional(ChatBotId).annotate({
    description: "The group AI, from `list`: unbind, update, pause, resume.",
  }),
  conversationId: Schema.optional(ChatConversationId).annotate({
    description:
      "bind: the group. cancel_delivery / retry_delivery / stop_chain: the group, needed only when this environment does not hold the request.",
  }),
  name: Schema.optional(ChatBotName),
  threadId: Schema.optional(ThreadId).annotate({
    description: "bind: an existing thread here to bind. Give this or `projectId`.",
  }),
  projectId: Schema.optional(ProjectId).annotate({
    description: "bind: make a new thread in this project, on its default model.",
  }),
  instructions: Schema.optional(ChatBotInstructions).annotate({
    description: "What the AI is for, as the group reads it; empty clears them.",
  }),
  instructionsPublic: Schema.optional(Schema.Boolean).annotate({
    description: "Members read the instructions too.",
  }),
  policy: Schema.optional(FwaiGroupAiPolicyInput),
  deliveryId: Schema.optional(ChatBotDeliveryId).annotate({
    description:
      "A group request, from `list`: open_delivery, cancel/retry_delivery, approve, approve_for_run, deny.",
  }),
  chainId: Schema.optional(ChatBotChainId).annotate({ description: "stop_chain: the chain." }),
  requestId: Schema.optional(RuntimeRequestId).annotate({
    description:
      "approve / approve_for_run / deny: which approval, when the request waits on more than one.",
  }),
  feedback: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))).annotate({
    description: "deny: told to the AI with the refusal.",
  }),
});
export type FwaiGroupAiToolInput = typeof FwaiGroupAiToolInput.Type;

/** A group request this environment holds, as `list` shows it. */
export const FwaiGroupAiRequest = Schema.Struct({
  deliveryId: ChatBotDeliveryId,
  chainId: ChatBotChainId,
  hop: NonNegativeInt,
  /** `waiting`: an approval or question waits for the owner. */
  state: Schema.Literals(["queued", "running", "waiting", "failing"]),
  trigger: ChatBotTrigger,
  rootUser: Schema.Struct({ userId: ChatUserId, username: Schema.NullOr(Schema.String) }),
  updatedAt: Schema.String,
});
export type FwaiGroupAiRequest = typeof FwaiGroupAiRequest.Type;

export const FwaiGroupAiListedBot = Schema.Struct({
  ...ChatBot.fields,
  /** Requests this environment holds for it, oldest first. */
  requests: Schema.Array(FwaiGroupAiRequest),
});
export type FwaiGroupAiListedBot = typeof FwaiGroupAiListedBot.Type;

export const FwaiGroupAiList = Schema.Struct({
  /** fwai Connect is linked here. */
  relayLinked: Schema.Boolean,
  /** The tunnel runs, so the relay can post requests here. */
  tunnel: Schema.Boolean,
  bots: Schema.Array(FwaiGroupAiListedBot),
  /**
   * The relay's view of these AIs' groups, through the app the message came from: requests still
   * queued there and failed ones (`failedDeliveries`), which `retry_delivery` takes.
   */
  relay: Schema.optional(Schema.Array(FwaiGroupAiGroupView)),
  /** Why `relay` is missing: no app started this run, or the app could not read it. */
  relayNote: Schema.optional(Schema.String),
});
export type FwaiGroupAiList = typeof FwaiGroupAiList.Type;

export const FwaiGroupAiToolResult = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["list", "unbind"]), list: FwaiGroupAiList }),
  Schema.Struct({ action: Schema.Literal("bind"), bot: ChatBot }),
  Schema.Struct({
    action: Schema.Literals([
      "update",
      "pause",
      "resume",
      "cancel_delivery",
      "retry_delivery",
      "stop_chain",
    ]),
    /** The group after the change, as the client's account reads it. */
    group: FwaiGroupAiGroupView,
  }),
  Schema.Struct({
    action: Schema.Literal("open_delivery"),
    /** The request's side chat (or the AI's thread); read it with the thread tools. */
    threadId: Schema.NullOr(ThreadId),
  }),
  Schema.Struct({
    action: Schema.Literals(["approve", "approve_for_run", "deny"]),
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    /** Set when `feedback` was left out because this approval takes none. */
    note: Schema.optional(Schema.String),
  }),
]);
export type FwaiGroupAiToolResult = typeof FwaiGroupAiToolResult.Type;

// `fwai_group_schedules`.

export const FwaiGroupSchedulesToolInput = Schema.Struct({
  action: Schema.Literals(["list", "set_enabled", "confirm", "delete", "edit"]),
  conversationId: Schema.optional(ChatConversationId).annotate({
    description:
      "The group. list without it reads every group an AI of this environment is in; the others need it unless `botId` is this environment's.",
  }),
  botId: Schema.optional(ChatBotId).annotate({ description: "The task's AI, from `list`." }),
  scheduleId: Schema.optional(ChatBotScheduleId),
  enabled: Schema.optional(Schema.Boolean).annotate({ description: "set_enabled: on or off." }),
  updatedAt: Schema.optional(IsoDateTime).annotate({
    description:
      "confirm: the task's `updatedAt` from `list`; a task changed since is not confirmed.",
  }),
  prompt: OrchestratorMcpUpdateScheduledTaskInput.fields.prompt.annotate({
    description: "edit: the task's new prompt.",
  }),
  title: OrchestratorMcpUpdateScheduledTaskInput.fields.title,
  schedule: OrchestratorMcpUpdateScheduledTaskInput.fields.schedule.annotate({
    description: "edit: when it runs, as `schedule_task` takes it.",
  }),
});
export type FwaiGroupSchedulesToolInput = typeof FwaiGroupSchedulesToolInput.Type;

export const FwaiGroupSchedulesToolResult = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["list", "set_enabled", "confirm", "delete"]),
    groups: Schema.Array(
      Schema.Struct({
        conversationId: ChatConversationId,
        bots: Schema.Array(Schema.Struct({ id: ChatBotId, name: Schema.String })),
        schedules: Schema.Array(ChatBotSchedule),
        error: Schema.optional(Schema.String),
      }),
    ),
  }),
  Schema.Struct({
    action: Schema.Literal("edit"),
    task: OrchestratorMcpScheduleTaskResult,
    /** The group confirms the changed task again before it runs. */
    note: Schema.String,
  }),
]);
export type FwaiGroupSchedulesToolResult = typeof FwaiGroupSchedulesToolResult.Type;
