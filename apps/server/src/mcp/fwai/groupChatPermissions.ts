// fwai: whether a group chat run may make a call, from the permission table and what its bot
// holds now (the permissions design §1, §3, §6). Pure: the gate (groupChatGate.ts) reads the
// bot's permissions on every call and acts on the answer.
import {
  type ChatGroupPermission,
  chatBotPresetGrant,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  FWAI_PERMISSIONS,
  type FwaiPermissionId,
  type FwaiPermissionSpec,
  fwaiPermissionDomain,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";

import { GROUP_SCHEDULE_TOOLS } from "../../chatBot/groupScheduleTools.ts";
import { narrowerRuntimeMode } from "../../orchestration-v2/fwai/fwaiRuntimePolicy.ts";
import { type ChatBotEffectivePermissions, permissionsOf } from "../../chatBot/ChatBotGrants.ts";
import {
  type ModeRefusal,
  type ModeRow,
  modeCall,
  modeDecision,
  modeRefusalText,
} from "./permissions/modeDecision.ts";
import { type ToolCondition, requiredPermissions } from "./permissions/toolPermissions.ts";
import { given } from "./argumentValues.ts";

export type { ChatBotEffectivePermissions };

/**
 * `allow` runs it; `ask` waits for the bot owner's answer: `permission` for a held call that
 * reaches past its thread, `mode` for the card its run mode asks (§7d); `refuse` never runs it.
 */
export type GroupCallDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "ask"; readonly for: "permission" | "mode" }
  /** `unresolved`: no action (or branch) of the call names what it needs. */
  | { readonly kind: "refuse"; readonly text: string; readonly unresolved?: boolean }
  /**
   * The bot lacks these: the call gets `permission_denied`, never a card to wait on (the
   * permissions design §7). Whether it may ask is the gate's to tell: it knows the request.
   */
  | { readonly kind: "denied"; readonly missing: ReadonlyArray<FwaiPermissionId> };

/**
 * The group's own schedule tools, as the group side names them. Only turning a task off is
 * managing it; any other save makes one (ChatBotSchedules.save checks it precisely).
 */
const groupSchedulePermissions = (
  name: string,
  args: Readonly<Record<string, unknown>>,
): ReadonlyArray<ChatGroupPermission> | undefined => {
  switch (name) {
    case "schedule_task":
      return args.scheduledTaskId !== undefined &&
        args.enabled === false &&
        args.title === undefined &&
        args.prompt === undefined &&
        args.schedule === undefined
        ? ["chat.schedules.manage"]
        : ["chat.schedules.create"];
    case "list_scheduled_tasks":
      return ["chat.schedules.create", "chat.schedules.manage"];
    case "delete_scheduled_task":
      return ["chat.schedules.manage"];
    default:
      return undefined;
  }
};

/**
 * What the owner's card for a group run's call lists: the group side for the group's own
 * schedule tools and `run_scheduled_task_now`, else what the table says this call needs.
 */
export const groupCallPermissions = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts?: ReadonlySet<ToolCondition>,
): ReadonlyArray<FwaiPermissionId> => {
  if (name === "run_scheduled_task_now") return ["chat.schedules.manage"];
  if (GROUP_SCHEDULE_TOOLS.has(name)) return groupSchedulePermissions(name, args) ?? [];
  return [...(requiredPermissions(name, args, facts) ?? [])];
};

/** The group's own tools, offered only in a group chat run; they act through the relay. */
const GROUP_CHAT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "fwai_chat_mention",
  "fwai_chat_history",
  "fwai_chat_attachment",
  "fwai_chat_attach",
  "fwai_chat_group_read",
  "fwai_chat_resolve",
]);

/**
 * A group tool that puts another of the owner's threads to work for the group: an environment
 * write by run mode (the permissions design §7d), never run unasked below full access.
 */
const GROUP_ENVIRONMENT_WRITES: ReadonlySet<string> = new Set(["fwai_chat_add_bot"]);

const spec = (id: FwaiPermissionId): FwaiPermissionSpec => FWAI_PERMISSIONS[id];

/**
 * Whether a bot's group-side grant counts for this tool's call: only on the group's own tools.
 * Elsewhere (the owner's tools that manage the group from here) a `chat.*` permission is never the
 * bot's to use, so it is never asked for there either.
 */
export const groupSideCounts = (name: string, id: FwaiPermissionId) =>
  fwaiPermissionDomain(id) !== "chat" ||
  GROUP_CHAT_TOOL_NAMES.has(name) ||
  GROUP_ENVIRONMENT_WRITES.has(name) ||
  GROUP_SCHEDULE_TOOLS.has(name) ||
  name === "run_scheduled_task_now";

/** What a bot not synced here yet holds: the default (普通) grant within the default ceiling. */
export const standardBotPermissions = (): Omit<ChatBotEffectivePermissions, "bot"> => {
  const grant = chatBotPresetGrant("standard");
  return permissionsOf(grant, grant.chat, DEFAULT_CHAT_BOT_MACHINE_CEILING);
};

/**
 * The mode an owner-started group run's calls are judged in: their own full-access thread's,
 * held under an administrator's ceiling as every run here is (SECURITY.md, managed policy).
 */
export const ownerAskedRuntimeMode = (broadestRuntimeMode: RuntimeMode | undefined) =>
  narrowerRuntimeMode("full-access", broadestRuntimeMode);

const missingPermissionText = (missing: ReadonlyArray<FwaiPermissionId>) =>
  `This group AI may not do that here: it needs ${missing
    .map((id) => `${id} (${spec(id).description})`)
    .join(", ")}.`;

/**
 * ⛔ and uncovered calls are refused. One not held is `denied`: the bot asks for it apart, never
 * in the call. A held call past its thread is refused under 普通 (and for a group write) and asks
 * the owner under 开发 and 所有; otherwise it runs as its side chat's modes say (§7d).
 */
export const groupCallDecision = (input: {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly held: Pick<ChatBotEffectivePermissions, "chat" | "fwai" | "requestable" | "snoozed">;
  readonly runtimeMode: RuntimeMode | undefined;
  /** The side chat's interaction mode; `default` unless given. */
  readonly interactionMode?: ProviderInteractionMode | undefined;
  /** A task the request's run delegated. */
  readonly subagent?: boolean | undefined;
  /** The request came from the group's scheduled task: nobody answers a card (§6a item 8). */
  readonly unattended?: boolean | undefined;
  /** Past the thread's own scope (another thread, project, repository, environment). */
  readonly reachesElsewhere: boolean;
  /**
   * The bot's owner started the request (groupChatOwnerAsked.ts): nothing waits for the owner to
   * vouch for the bot, and the call runs as in the owner's own full-access thread, whose cards
   * and unattended refusals stay, under `broadestRuntimeMode`.
   */
  readonly ownerAsked?: boolean | undefined;
  /** The broadest mode an administrator lets a run take here (`scope.runtimeModeCeiling`). */
  readonly broadestRuntimeMode?: RuntimeMode | undefined;
  /** What the gate found out about this call before it runs (groupChatGate.ts `callFacts`). */
  readonly facts?: ReadonlySet<ToolCondition>;
}): GroupCallDecision => {
  const { name, args, held, facts, broadestRuntimeMode } = input;
  const unattended = input.unattended === true;
  const ownerAsked = input.ownerAsked === true;
  const modes = {
    runtimeMode: ownerAsked
      ? ownerAskedRuntimeMode(broadestRuntimeMode)
      : (input.runtimeMode ?? "approval-required"),
    interactionMode: input.interactionMode ?? "default",
  } as const;
  const reachesElsewhere = input.reachesElsewhere && !ownerAsked;
  const refuseFor = (reason: ModeRefusal, row?: ModeRow): GroupCallDecision => ({
    kind: "refuse",
    text: modeRefusalText(name, reason, { modes, row, broadestRuntimeMode }),
  });
  // In a group run it runs the group's own task (the permissions design §3 K): the group side.
  if (name === "run_scheduled_task_now") {
    if (!held.chat.has("chat.schedules.manage")) {
      return { kind: "denied", missing: ["chat.schedules.manage"] };
    }
    if (modes.interactionMode === "plan") return refuseFor("plan");
    if (modes.runtimeMode === "full-access") return { kind: "allow" };
    return unattended ? refuseFor("unattended") : { kind: "ask", for: "mode" };
  }
  const groupSchedule = groupSchedulePermissions(name, args);
  if (groupSchedule !== undefined && GROUP_SCHEDULE_TOOLS.has(name)) {
    // Plan mode changes nothing, the group's tasks included.
    if (modes.interactionMode === "plan" && name !== "list_scheduled_tasks") {
      return refuseFor("plan");
    }
    return groupSchedule.some((permission) => held.chat.has(permission))
      ? { kind: "allow" }
      : { kind: "denied", missing: [groupSchedule[0]!] };
  }
  const needed = requiredPermissions(name, args, facts);
  if (needed === undefined) {
    return {
      kind: "refuse",
      text: "A run started from a group chat cannot use this tool, or this action of it.",
      unresolved: true,
    };
  }
  const forbidden = [...needed].filter(
    (id) => spec(id).bot === "never" || !groupSideCounts(name, id),
  );
  if (forbidden.length > 0) return { kind: "refuse", text: missingPermissionText(forbidden) };
  const chatTool = GROUP_CHAT_TOOL_NAMES.has(name);
  // A group write is held on the group side like a chat tool, but runs as the modes say.
  const groupWrite = GROUP_ENVIRONMENT_WRITES.has(name);
  const missing = [...needed].filter((id) =>
    fwaiPermissionDomain(id) === "chat"
      ? !held.chat.has(id as ChatGroupPermission)
      : !held.fwai.has(id),
  );
  // A missing permission is never waited on in the call: the bot asks for it apart, under 开发
  // and 所有 (fwai_permission_request), and the request ends meanwhile.
  if (missing.length > 0) return { kind: "denied", missing };
  if (chatTool) return { kind: "allow" };
  // Nobody is there to vouch for an AI added to the group by a scheduled run, in any mode.
  if (groupWrite && unattended) return refuseFor("unattended");
  // 普通 cannot ask for more, nor a group write: a held call past its thread's scope is refused.
  if (reachesElsewhere && (groupWrite || !held.requestable)) {
    return {
      kind: "refuse",
      text: "This group AI may do that only in its own thread, not elsewhere.",
    };
  }
  const call = modeCall(name, args, facts);
  const mode =
    call === undefined
      ? ({ kind: "confirm" } as const)
      : modeDecision({
          ...modes,
          broadestRuntimeMode,
          unattended,
          subagent: input.subagent === true,
          call,
        });
  if (mode.kind === "refuse") return refuseFor(mode.reason, call?.row);
  // Held but past the thread: the owner answers for the bot under 开发 and 所有.
  if (reachesElsewhere) {
    return unattended ? refuseFor("unattended") : { kind: "ask", for: "permission" };
  }
  if (mode.kind === "confirm") return { kind: "ask", for: "mode" };
  // The added AI reads the group and its thread, so its owner confirms it in every mode.
  if (groupWrite && !ownerAsked) return { kind: "ask", for: "permission" };
  if (name === "preview_act" && given(args.secretRef)) {
    if (unattended) return refuseFor("unattended");
    return ownerAsked ? { kind: "allow" } : { kind: "ask", for: "mode" };
  }
  return { kind: "allow" };
};
