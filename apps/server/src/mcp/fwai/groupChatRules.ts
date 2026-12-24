// fwai: the pure rules of the group chat gate (groupChatGate.ts) that need no service: which tools a
// group chat run is offered, the owner-only schedule fields, and what counts as the run's own
// reach. `fwai_tool_permissions` (toolPermissions/lookup.ts) answers from the same functions.
import { GROUP_SCHEDULE_TOOLS } from "../../chatBot/groupScheduleTools.ts";
import { BOT_HIDDEN_TOOLS } from "./permissions/botNever.ts";

/** Tools only a group chat run is offered; `fwai_chat_mention` only its own thread's run. */
const GROUP_CHAT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "fwai_chat_mention",
  "fwai_chat_history",
  "fwai_chat_attachment",
  "fwai_chat_attach",
  "fwai_chat_group_read",
  "fwai_permission_request",
  "fwai_chat_add_bot",
  "fwai_chat_resolve",
]);

/**
 * They shape the delivery's reply, its group, or what the group sees of the bot's earlier
 * replies: only its own run in the bound thread, never a delegated task.
 */
export const GROUP_CHAT_MAIN_RUN_ONLY: ReadonlySet<string> = new Set([
  "fwai_chat_mention",
  "fwai_chat_attach",
  // A delegated task's refusal goes to its parent, which asks (the permissions design §7.9).
  "fwai_permission_request",
  "fwai_chat_add_bot",
  "fwai_chat_resolve",
]);

/** Where a caller runs, as the group chat gate tells callers apart. */
export interface GroupRunPlace {
  readonly groupChat: boolean;
  readonly subagent: boolean;
  /** The delivery's own run (`fwaiRun.botDeliveryId`), not one its work started. */
  readonly mainRun: boolean;
}

/**
 * Whether a caller may see `name`, on top of the tool's own `EnabledWhen`. A group chat run never
 * sees a tool every call of which needs a permission no bot can hold.
 */
export const groupChatOffersTo = (name: string, place: GroupRunPlace): boolean => {
  if (!place.groupChat) return !GROUP_CHAT_ONLY_TOOLS.has(name);
  if (BOT_HIDDEN_TOOLS.has(name)) return false;
  if (GROUP_CHAT_MAIN_RUN_ONLY.has(name)) return !place.subagent && place.mainRun;
  if (GROUP_SCHEDULE_TOOLS.has(name) || name === "run_scheduled_task_now") return !place.subagent;
  return true;
};

export const GROUP_CHAT_REFUSAL =
  "A run started from a group chat may only use tools for work in this thread; this one is not available here.";

export const GROUP_SCHEDULE_OWNER_REFUSAL =
  "A group chat's scheduled task keeps its AI's model and workspace, and only the environment's owner sees or rotates its webhook.";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** `schedule_task` fields and actions only the owner's own runs use. */
export const OWNER_ONLY_SCHEDULE_FIELDS = ["modelSelection", "workspace", "deliveryId"] as const;

export const ownerOnlySchedule = (payload: unknown) => {
  const args = record(payload) ?? {};
  return (
    (args.action !== undefined && args.action !== "save") ||
    OWNER_ONLY_SCHEDULE_FIELDS.some((field) => args[field] !== undefined)
  );
};

/** `fwai_chat_add_bot` names the owner's other thread it adds: that is what it is for. */
export const ownReach = (name: string, args: Record<string, unknown>) => {
  if (name !== "fwai_chat_add_bot") return args;
  const { threadId: _added, ...rest } = args;
  return rest;
};

export const GROUP_RUN_NOW_CALLER_REFUSAL =
  "Only the group chat request's own run, not a delegated task or a run a scheduled task woke, can run a group scheduled task now.";

/** `run_scheduled_task_now` from a run that is not the request's own, or a scheduled request's. */
export const groupRunNowCallerRefused = (place: GroupRunPlace, scheduled: boolean) =>
  place.subagent || !place.mainRun || scheduled;
