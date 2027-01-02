// fwai: what a run a group chat started may call. `groupChatTool`, on every tool, looks each call
// up in the permission table against what the bot holds now (groupChatPermissions.ts); one it
// does not hold is denied, and one that reaches past this thread or that its mode asks about
// waits for the owner's confirm card (groupChatConfirm.ts).
import {
  type ChatGroupPermission,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  FWAI_PERMISSIONS,
  type FwaiPermissionId,
  type ProviderInteractionMode,
  ScheduledTaskId,
  OrchestratorMcpDeleteScheduledTaskResult,
  OrchestratorMcpListScheduledTasksResult,
  OrchestratorMcpScheduleTaskResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, type McpServer } from "effect/ai";

import * as ChatBotContent from "../../chatBot/ChatBotContent.ts";
import * as ChatBotGrants from "../../chatBot/ChatBotGrants.ts";
import * as ChatBotScheduleHook from "../../chatBot/ChatBotScheduleHook.ts";
import * as ChatBotSchedules from "../../chatBot/ChatBotSchedules.ts";
import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import { deliveryTabIds, rememberDeliveryTab } from "../../chatBot/chatBotDeliveryTabs.ts";
import { rememberScreenshot } from "../../chatBot/chatBotScreenshots.ts";
import { GROUP_SCHEDULE_TOOLS } from "../../chatBot/groupScheduleTools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import {
  type AgentWindow,
  type ApprovalSubjectServices,
  approvalSubjectServices,
} from "./approveForOthers.ts";
import { given } from "./argumentValues.ts";
import * as CollaboratorGate from "./collaboratorGate.ts";
import { ModeCleared } from "./modeCleared.ts";
import * as ModeGate from "./modeGate.ts";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { isGroupChatCaller } from "./chatBotCaller.ts";
import {
  groupCallDecision,
  groupCallPermissions,
  ownerAskedRuntimeMode,
  standardBotPermissions,
} from "./groupChatPermissions.ts";
import {
  callShapes,
  requiredPermissions,
  TOOL_PERMISSIONS,
  toolPermissionRule,
  type ToolCondition,
} from "./permissions/toolPermissions.ts";
import { botNeverPermission, botNeverRefusal } from "./permissions/botNever.ts";
import { argumentCallFacts } from "./permissions/callFacts.ts";
import { CANNOT_ASK_TEXT } from "./permissions/modeDecision.ts";
import { GROUP_SECRET_CARD_REFUSAL, GroupOwnerApproved } from "./callerRun.ts";
import { confirmCall, opensInnerCard, withHeldApproval } from "./confirmCall.ts";
import { groupRequester, ownerAnswerText, ownerApprovalSubject } from "./groupChatConfirm.ts";
import { approvalNeed, ownerStartedRequest } from "./groupChatOwnerAsked.ts";
import {
  DELIVERY_ENDED_REFUSAL,
  hardRuleRefusal,
  mayRequestPermission,
} from "./groupChatHardRules.ts";
import { permissionDenied, permissionDeniedResult } from "./groupChatPermissionDenied.ts";
import { queuedRunRefusal } from "./queuedRunIdentity.ts";
import {
  GROUP_CHAT_REFUSAL,
  GROUP_RUN_NOW_CALLER_REFUSAL,
  GROUP_SCHEDULE_OWNER_REFUSAL,
  groupChatOffersTo,
  groupRunNowCallerRefused,
  ownerOnlySchedule,
  ownReach,
} from "./groupChatRules.ts";
import { OWN_THREAD_ONLY } from "./agentWindowTool.ts";
import { PLUGIN_TOOL_ENABLED } from "./plugins/sessionTools.ts";
import { FWAI_TOOL_PERMISSIONS_TOOL } from "./toolPermissions/lookup.ts";

export { GROUP_CHAT_MAIN_RUN_ONLY } from "./groupChatRules.ts";
export { GROUP_SCHEDULE_OWNER_REFUSAL };

/**
 * The group's own scheduled tasks: never a delegated child's, and handled by
 * ChatBotSchedules, which keeps them to the bot's thread and the member who made them.
 */
export { GROUP_SCHEDULE_TOOLS };

/** Issue tools whose project defaults to the thread's; set it explicitly for a group run. */
const ISSUE_PROJECT_TOOLS: ReadonlySet<string> = new Set([
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "fwai_issue_update",
  "link_issue",
  "unlink_issue",
]);

/** Arguments that can point a forge tool at any repository; a group run works in its own. */
const FOREIGN_TARGET_KEYS = ["url", "urls", "repository", "host"] as const;
const isForgeTool = (name: string) =>
  name.includes("pull_request") || name.includes("issue") || name.startsWith("ci_");

/**
 * Tools that act on one tab, which falls back to the thread's latest (maybe the owner's) when none
 * is named: a group run names one it opened, or has exactly one to fall back to.
 */
const TAB_TOOLS: ReadonlySet<string> = new Set([
  ...Object.keys(TOOL_PERMISSIONS).filter(
    (name) => name.startsWith("preview_") && name !== "preview_open",
  ),
  "t3_preview_close",
]);

/** Preview tabs each delivery opened itself; it may reuse those, never the owner's. */
const rememberTab = (deliveryId: string, threadId: string | undefined, result: unknown) => {
  if (record(result)?.isError === true || threadId === undefined) return;
  const structured = record(record(result)?.structuredContent);
  const tabId = structured?.tabId;
  if (typeof tabId !== "string") return;
  rememberDeliveryTab(deliveryId, tabId, threadId);
};

/** `EnabledWhen` of `fwai_chat_history`: only a group chat run is offered it. */
const groupChatHistoryEnabled = (): boolean => groupChatOffers("fwai_chat_history", currentScope());
/** `EnabledWhen` of `fwai_chat_attachment`: like `fwai_chat_history`, subagents included. */
const groupChatAttachmentEnabled = (): boolean =>
  groupChatOffers("fwai_chat_attachment", currentScope());
/** `EnabledWhen` of `fwai_chat_mention`: only the delivery's own run in its bound thread. */
const groupChatMentionEnabled = (): boolean => groupChatOffers("fwai_chat_mention", currentScope());
/** `EnabledWhen` of `fwai_chat_attach`: like `fwai_chat_mention`. */
const groupChatAttachEnabled = (): boolean => groupChatOffers("fwai_chat_attach", currentScope());
/** `EnabledWhen` of `fwai_chat_group_read`: like `fwai_chat_history`. */
const groupChatGroupReadEnabled = (): boolean =>
  groupChatOffers("fwai_chat_group_read", currentScope());

/** `EnabledWhen` of `fwai_permission_request`: like `fwai_chat_mention`. */
const groupChatPermissionRequestEnabled = (): boolean =>
  groupChatOffers("fwai_permission_request", currentScope());
/** `EnabledWhen` of `fwai_chat_add_bot`: like `fwai_chat_mention`. */
const groupChatAddBotEnabled = (): boolean => groupChatOffers("fwai_chat_add_bot", currentScope());
/** `EnabledWhen` of `fwai_chat_resolve`: like `fwai_chat_mention`. */
const groupChatResolveEnabled = (): boolean => groupChatOffers("fwai_chat_resolve", currentScope());

/** Each group chat tool's own `EnabledWhen`, kept by reference so budgets can leave them out. */
const GROUP_CHAT_ENABLED_BY_TOOL: ReadonlyMap<string, () => boolean> = new Map([
  ["fwai_chat_history", groupChatHistoryEnabled],
  ["fwai_chat_attachment", groupChatAttachmentEnabled],
  ["fwai_chat_mention", groupChatMentionEnabled],
  ["fwai_chat_attach", groupChatAttachEnabled],
  ["fwai_chat_group_read", groupChatGroupReadEnabled],
  ["fwai_permission_request", groupChatPermissionRequestEnabled],
  ["fwai_chat_add_bot", groupChatAddBotEnabled],
  ["fwai_chat_resolve", groupChatResolveEnabled],
]);

/** The group chat tools' own `EnabledWhen`s: no agent outside a group chat run is offered them. */
export const GROUP_CHAT_ONLY_ENABLED: ReadonlySet<unknown> = new Set(
  GROUP_CHAT_ENABLED_BY_TOOL.values(),
);

/** For context budgets: a registered tool any agent outside a group chat run may be offered. */
export const offeredOutsideGroupChatRuns = (entry: {
  readonly annotations: Context.Context<never>;
}) =>
  !GROUP_CHAT_ONLY_ENABLED.has(Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen));

const currentScope = () => {
  const fiber = Fiber.getCurrent();
  return fiber === undefined
    ? undefined
    : Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
};

/**
 * Whether the request's caller may see `name`, on top of the tool's own `EnabledWhen`. A group chat
 * run never sees a tool every call of which needs a permission no bot can hold.
 */
export const groupChatOffers = (
  name: string,
  scope: McpInvocationContext.McpInvocationScope | undefined,
): boolean =>
  groupChatOffersTo(name, {
    groupChat: isGroupChatCaller(scope),
    subagent: scope?.thread?.subagent === true,
    mainRun: scope?.fwaiRun?.botDeliveryId !== undefined,
  });

export interface GroupChatGateServices extends CollaboratorGate.CollaboratorGateServices {
  readonly projects: Option.Option<ProjectStore.ProjectStoreV2["Service"]>;
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly path: Option.Option<Path.Path>;
  readonly schedules: Option.Option<ChatBotSchedules.ChatBotSchedules["Service"]>;
  readonly deliveries: Option.Option<ChatBotStore.ChatBotStore["Service"]>;
  /** What each bot holds now; without it a bot holds the default (普通) preset. */
  readonly grants: Option.Option<ChatBotGrants.ChatBotGrants["Service"]>;
  readonly scheduleHook: Option.Option<ChatBotScheduleHook.ChatBotScheduleHook["Service"]>;
  /** Whether the gateway is connected; without it a bot's `fwai_gateway` connect counts as not. */
  readonly gatewayAuth?: Option.Option<FwaiGatewayAuth.FwaiGatewayAuth["Service"]>;
  /** Where an approval card reads the item it approves from. */
  readonly approvalSubjects?: ApprovalSubjectServices;
  /** The personal agent's window, which approves its own tasks' requests. */
  readonly agentWindow?: AgentWindow;
}

export const groupChatGateServices = Effect.gen(function* () {
  return {
    projects: yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
    fileSystem: yield* Effect.serviceOption(FileSystem.FileSystem),
    path: yield* Effect.serviceOption(Path.Path),
    schedules: yield* Effect.serviceOption(ChatBotSchedules.ChatBotSchedules),
    deliveries: yield* Effect.serviceOption(ChatBotStore.ChatBotStore),
    grants: yield* Effect.serviceOption(ChatBotGrants.ChatBotGrants),
    scheduleHook: yield* Effect.serviceOption(ChatBotScheduleHook.ChatBotScheduleHook),
    gatewayAuth: yield* Effect.serviceOption(FwaiGatewayAuth.FwaiGatewayAuth),
    projections: yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
    content: yield* Effect.serviceOption(ChatBotContent.ChatBotContent),
    scheduledTasks: yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService),
    approvalSubjects: yield* approvalSubjectServices,
    agentWindow: yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService),
  } satisfies GroupChatGateServices;
});

type Refused = { readonly refused: string };
type Checked = { readonly payload: unknown } | Refused;

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** `delegate_task`'s target, which some providers send as JSON text. */
const targetOf = (value: unknown) => {
  if (typeof value !== "string") return record(value);
  try {
    return record(JSON.parse(value));
  } catch {
    return undefined;
  }
};

/** The group chat thread's checkout: its worktree, else its project's folder; none without one. */
export const groupChatWorkspaceRoot = Effect.fn("groupChatGate.workspaceRoot")(function* (
  scope: McpInvocationContext.McpInvocationScope | undefined,
  projects: Option.Option<ProjectStore.ProjectStoreV2["Service"]>,
) {
  const thread = scope?.fwaiRun?.groupChat;
  if (thread === undefined) return undefined;
  if (thread.worktreePath !== null) return thread.worktreePath;
  if (thread.projectId === null || Option.isNone(projects)) return undefined;
  const project = yield* projects.value
    .getShell(thread.projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  return Option.isNone(project) ? undefined : project.value.workspaceRoot;
});

/** Every upload path, resolved through links, must be inside the thread's checkout. */
const uploadsInsideWorkspace = Effect.fn("groupChatGate.uploadsInsideWorkspace")(function* (
  paths: ReadonlyArray<unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) {
  const thread = scope.fwaiRun?.groupChat;
  if (
    thread === undefined ||
    thread.projectId === null ||
    Option.isNone(services.fileSystem) ||
    Option.isNone(services.path)
  ) {
    return false;
  }
  const fs = services.fileSystem.value;
  const path = services.path.value;
  const root = yield* groupChatWorkspaceRoot(scope, services.projects);
  if (root === undefined) return false;
  const realRoot = yield* fs.realPath(root).pipe(Effect.option);
  if (Option.isNone(realRoot)) return false;
  for (const candidate of paths) {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return false;
    const real = yield* fs.realPath(candidate).pipe(Effect.option);
    if (Option.isNone(real)) return false;
    const relative = path.relative(realRoot.value, real.value);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  }
  return true;
});

const THREAD_KEY = /threadIds?$/iu;
const PROJECT_KEY = /projectIds?$/iu;
const ELSEWHERE_KEY = /^(environmentIds?|peerIds?|allProjects)$/iu;
const NESTING_MAX = 6;

/** A thread or project argument that names another one; strings and arrays of them. */
const namesOther = (value: unknown, own: string | null | undefined) =>
  (Array.isArray(value) ? value : [value]).some(
    (item) => item !== undefined && item !== null && item !== false && item !== own,
  );

/** Where a call's arguments reach past this thread: the first such argument found. */
export type ReachTarget = "thread" | "project" | "environment" | "repository";

/**
 * Arguments that reach past this thread, at any depth: another environment, peer, thread or
 * project, every project, or, for forge tools, a repository named by url, repository or host.
 * Nested past what it reads counts as another environment.
 */
const reachTarget = (
  name: string,
  value: unknown,
  scope: McpInvocationContext.McpInvocationScope,
  depth = 0,
): ReachTarget | undefined => {
  if (depth > NESTING_MAX) return "environment";
  if (Array.isArray(value)) {
    for (const item of value) {
      const target = reachTarget(name, item, scope, depth + 1);
      if (target !== undefined) return target;
    }
    return undefined;
  }
  // `delegate_task` takes its target as JSON text from some providers.
  const args = targetOf(value);
  if (args === undefined) return undefined;
  for (const [key, entry] of Object.entries(args)) {
    if (entry === undefined) continue;
    if (ELSEWHERE_KEY.test(key)) {
      if (entry === false) continue;
      return key === "allProjects" ? "project" : "environment";
    }
    if (THREAD_KEY.test(key)) {
      if (namesOther(entry, scope.thread?.threadId)) return "thread";
      continue;
    }
    if (PROJECT_KEY.test(key)) {
      if (namesOther(entry, scope.fwaiRun?.groupChat?.projectId)) return "project";
      continue;
    }
    if (isForgeTool(name) && (FOREIGN_TARGET_KEYS as ReadonlyArray<string>).includes(key)) {
      return "repository";
    }
    if (typeof entry === "object" || (key === "target" && typeof entry === "string")) {
      const target = reachTarget(name, entry, scope, depth + 1);
      if (target !== undefined) return target;
    }
  }
  return undefined;
};

export const reachesElsewhere = (
  name: string,
  value: unknown,
  scope: McpInvocationContext.McpInvocationScope,
): boolean => reachTarget(name, value, scope) !== undefined;

/**
 * What a group chat run's call gets (groupChatPermissions.ts), with what its bot holds now and
 * its thread's mode: never the policy frozen into the delivery.
 */
const groupChatDecision = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  held: Parameters<typeof groupCallDecision>[0]["held"],
  facts?: ReadonlySet<ToolCondition>,
  run?: {
    readonly interactionMode?: ProviderInteractionMode | undefined;
    readonly unattended?: boolean | undefined;
    /** The bot's owner started the request (`groupCallDecision`'s `ownerAsked`). */
    readonly ownerAsked?: boolean | undefined;
  },
) =>
  groupCallDecision({
    name,
    args,
    held,
    runtimeMode: scope.fwaiRun?.groupChat?.runtimeMode,
    interactionMode: run?.interactionMode,
    subagent: scope.thread?.subagent === true,
    unattended: run?.unattended,
    reachesElsewhere: reachesElsewhere(name, ownReach(name, args), scope),
    ownerAsked: run?.ownerAsked,
    broadestRuntimeMode: scope.runtimeModeCeiling,
    ...(facts === undefined ? {} : { facts }),
  });

/**
 * Whether the call does not run unasked: it waits for the owner, or never runs. `held` is what
 * the bot holds now, the default (普通) preset unless given.
 */
export const asksOwner = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  held: Parameters<typeof groupCallDecision>[0]["held"] = standardBotPermissions(),
): boolean => groupChatDecision(name, args, scope, held).kind !== "allow";

/**
 * What the bot lacks for every way of calling `name`, the fewest first; empty when some call of it
 * is held (it may still need the owner's confirmation). Undefined for a tool outside the table.
 */
export const groupChatToolMissing = (
  name: string,
  held: Held,
): ReadonlyArray<FwaiPermissionId> | undefined => {
  const shapes = callShapes(name);
  if (shapes.length === 0) return undefined;
  let fewest: ReadonlyArray<FwaiPermissionId> | undefined;
  for (const args of shapes) {
    const decision = groupCallDecision({
      name,
      args,
      held,
      runtimeMode: "full-access",
      reachesElsewhere: false,
    });
    if (decision.kind !== "denied") return [];
    if (fewest === undefined || decision.missing.length < fewest.length) fewest = decision.missing;
  }
  return fewest;
};

/**
 * What a default (普通) bot runs unasked in a full-access side chat for at least one of its
 * actions. Internal names; for comparisons, since the gate checks every call's own arguments.
 */
export const GROUP_CHAT_TOOLS: ReadonlySet<string> = new Set(
  Object.keys(TOOL_PERMISSIONS).filter((name) =>
    callShapes(name).some(
      (args) =>
        groupCallDecision({
          name,
          args,
          held: standardBotPermissions(),
          runtimeMode: "full-access",
          reachesElsewhere: false,
        }).kind === "allow",
    ),
  ),
);

/**
 * A group chat run's arguments: uploads from the checkout only. May fill in the project or keep
 * a preview from reusing the owner's tab.
 */
const checkGroupChatArguments = Effect.fn("groupChatGate.checkArguments")(function* (
  name: string,
  payload: unknown,
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) {
  const args = record(payload) ?? {};
  const thread = scope.fwaiRun?.groupChat;
  const refuse = (text: string): Checked => ({ refused: text });
  if (name === "request_secret" && typeof args.name !== "string") {
    return refuse(GROUP_SECRET_CARD_REFUSAL);
  }
  if (name === "preview_act") {
    if (args.action === "upload" && Array.isArray(args.paths) && args.paths.length > 0) {
      if (!(yield* uploadsInsideWorkspace(args.paths, scope, services))) {
        return refuse(
          "A run started from a group chat may only upload files from this thread's checkout.",
        );
      }
    }
  }
  if (name === "preview_open") {
    if (!given(args.tabId)) return { payload: { ...args, reuseExistingTab: false } } as Checked;
    const delivery = scope.fwaiRun?.originBotDeliveryId;
    const own = delivery === undefined ? undefined : deliveryTabIds(delivery);
    if (typeof args.tabId !== "string" || own?.has(args.tabId) !== true) {
      return refuse(
        "A run started from a group chat may only reuse preview tabs it opened: omit tabId to open a new one, then use preview_navigate on it.",
      );
    }
  }
  if (TAB_TOOLS.has(name)) {
    const delivery = scope.fwaiRun?.originBotDeliveryId;
    const own = delivery === undefined ? new Set<string>() : deliveryTabIds(delivery);
    if (given(args.tabId)) {
      if (typeof args.tabId === "string" && own.has(args.tabId)) return { payload } as Checked;
      return refuse(
        "A run started from a group chat may only use preview tabs it opened: open one with preview_open and pass its tabId.",
      );
    }
    if (own.size === 0) {
      return refuse("Open a preview tab with preview_open first, then pass its tabId.");
    }
    if (own.size > 1) {
      return refuse(`Pass tabId: this request opened ${own.size} tabs (${[...own].join(", ")}).`);
    }
    return { payload: { ...args, tabId: [...own][0] } } as Checked;
  }
  if (ISSUE_PROJECT_TOOLS.has(name) && !given(args.projectId)) {
    if (thread?.projectId == null) return refuse(GROUP_CHAT_REFUSAL);
    return { payload: { ...args, projectId: thread.projectId } } as Checked;
  }
  return { payload } as Checked;
});

const refusal = (text: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });

const success = (structuredContent: unknown) =>
  new McpSchema.CallToolResult({
    isError: false,
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  });

const encodeSaved = Schema.encodeSync(OrchestratorMcpScheduleTaskResult);
const encodeListed = Schema.encodeSync(OrchestratorMcpListScheduledTasksResult);
const encodeDeleted = Schema.encodeSync(OrchestratorMcpDeleteScheduledTaskResult);

/**
 * The handler-only facts a bot's call is judged with before it runs: `fwai_gateway` connect while
 * the gateway is not connected approves its sign-in as the owner's account.
 */
const botCallFacts = (
  name: string,
  args: Record<string, unknown>,
  services: GroupChatGateServices,
) => ModeGate.gatewayCallFacts(name, args, services.gatewayAuth);

/**
 * Every handler-only fact the call is judged with, found out for this call: never assumed, so a
 * call is asked for what it does, not for what some call of the tool might do.
 */
const gateCallFacts = Effect.fn("groupChatGate.callFacts")(function* (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) {
  // Reach first, as collaboratorGate does: another thread's mode is never read for this run, so
  // configuring one counts as raising it.
  const configuresElsewhere = name === "t3_thread_configure" && reachesElsewhere(name, args, scope);
  const facts = new Set<ToolCondition>([
    ...(yield* botCallFacts(name, args, services)),
    ...(configuresElsewhere
      ? !given(args.runtimeMode)
        ? []
        : (["thread.runtimeModeWidens"] as const)
      : yield* CollaboratorGate.threadConfigureFacts(name, args, scope, services)),
  ]);
  for (const fact of argumentCallFacts(name, args)) facts.add(fact);
  return facts;
});

const INVALID_CALL = (name: string) =>
  `This call's \`action\` or another argument is not one ${name} accepts: fix it per the tool's schema and call it again.`;

/** A group run's schedule tools, answered by ChatBotSchedules instead of upstream's handlers. */
const groupSchedule = Effect.fn("groupChatGate.groupSchedule")(function* (
  name: string,
  payload: unknown,
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) {
  if (Option.isNone(services.schedules)) return refusal(GROUP_CHAT_REFUSAL);
  const schedules = services.schedules.value;
  const caller = {
    originBotDeliveryId: scope.fwaiRun?.originBotDeliveryId,
    subagent: scope.thread?.subagent === true,
    requestNamespace: scope.requestNamespace,
  };
  const answer = <A>(
    effect: Effect.Effect<A, ChatBotSchedules.ChatBotScheduleError>,
    encode: (value: A) => unknown,
  ) =>
    effect.pipe(
      Effect.match({
        onFailure: (error) => refusal(error.message),
        onSuccess: (value) => success(encode(value)),
      }),
    );
  if (name === "schedule_task") return yield* answer(schedules.save(caller, payload), encodeSaved);
  if (name === "list_scheduled_tasks") {
    return yield* answer(schedules.list(caller, payload), encodeListed);
  }
  return yield* answer(schedules.remove(caller, payload), encodeDeleted);
});

/** Upstream's schedule tools, and the argument naming the task each acts on. */
const SCHEDULE_TASK_ARGUMENT: Readonly<Record<string, string>> = {
  schedule_task: "scheduledTaskId",
  delete_scheduled_task: "scheduledTaskId",
  run_scheduled_task_now: "taskId",
};

const GROUP_TASK_REFUSAL =
  "This scheduled task belongs to a group chat; only its group or this environment's owner can change or run it.";

/**
 * Another account's run here (a thread shared with a collaborator) goes through upstream's
 * schedule tools: it never sees, changes, deletes or runs a group chat's tasks.
 */
const otherAccountSchedule = Effect.fn("groupChatGate.otherAccountSchedule")(function* <A, E, R>(
  name: string,
  payload: unknown,
  services: GroupChatGateServices,
  handle: (payload: unknown) => Effect.Effect<A, E, R>,
) {
  if (Option.isNone(services.schedules)) return yield* handle(payload);
  const groupTasks = yield* services.schedules.value.groupTaskIds;
  if (name === "list_scheduled_tasks") {
    const result = yield* handle(payload);
    const structured = record(record(result)?.structuredContent);
    if (record(result)?.isError === true || !Array.isArray(structured?.tasks)) return result;
    return success({
      ...structured,
      tasks: structured.tasks.filter(
        (task) => !groupTasks.has(String(record(task)?.scheduledTaskId).trim()),
      ),
    });
  }
  // Compared as the tool's schema will decode it: ScheduledTaskId trims.
  const id = record(payload)?.[SCHEDULE_TASK_ARGUMENT[name] ?? ""];
  if (typeof id === "string" && groupTasks.has(id.trim())) return refusal(GROUP_TASK_REFUSAL);
  return yield* handle(payload);
});

/** The delivery the run works for, as this environment holds it. */
export const deliveryOf = (
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) => {
  const deliveryId = scope.fwaiRun?.originBotDeliveryId;
  return deliveryId === undefined || Option.isNone(services.deliveries)
    ? Effect.undefined
    : services.deliveries.value.get(deliveryId);
};

const raw0 = (payload: unknown) => record(payload) ?? {};

/** What a request its bot's owner started holds: the bot's own, and all the ceiling allows. */
const withinCeiling = Effect.fn("groupChatGate.withinCeiling")(function* (
  held: Held,
  services: GroupChatGateServices,
): Effect.fn.Return<Held> {
  const ceiling = Option.isNone(services.grants)
    ? DEFAULT_CHAT_BOT_MACHINE_CEILING
    : (yield* services.grants.value.ceiling).ceiling;
  const grantable = ceiling.fwai.filter((id) => FWAI_PERMISSIONS[id].bot === "grantable");
  return { ...held, fwai: new Set([...held.fwai, ...grantable]) };
});

/** Whether the bot's owner started the request the run works for (`ownerStartedRequest`). */
const ownerStartedDelivery = (
  row: ChatBotStore.StoredDelivery | undefined,
  services: GroupChatGateServices,
) =>
  row === undefined || Option.isNone(services.deliveries)
    ? Effect.succeed(false)
    : services.deliveries.value.bots.pipe(Effect.map((bots) => ownerStartedRequest(row, bots)));

/**
 * What the run's bot holds now, and whether its owner started the request: then it also holds
 * what the ceiling allows. The gate, the tool listing and `fwai_tool_permissions` all read this.
 */
export const groupRunHeld = Effect.fn("groupChatGate.groupRunHeld")(function* (
  row: ChatBotStore.StoredDelivery | undefined,
  services: GroupChatGateServices,
) {
  const ownerAsked = yield* ownerStartedDelivery(row, services);
  const botHeld = yield* heldBy(row, services);
  const held = ownerAsked ? yield* withinCeiling(botHeld, services) : botHeld;
  return { held, ownerAsked };
});

const BOUND_THREAD_ASK_REFUSAL =
  "This request runs in your own thread, not a side chat, so it cannot ask your owner for permissions. Say in one line that you are not allowed to do that here, and end this request.";

const HOLDS_NOTHING = {
  chat: new Set<never>(),
  fwai: new Set<never>(),
  requestable: false,
} as const;

/**
 * What the run's bot holds now. Without a grants service (unit tests) the default (普通) preset;
 * with one, a delivery or bot it does not know holds nothing.
 */
type Held = Parameters<typeof groupCallDecision>[0]["held"];

const heldBy = (
  row: ChatBotStore.StoredDelivery | undefined,
  services: GroupChatGateServices,
): Effect.Effect<Held> => {
  if (Option.isNone(services.grants)) {
    return withGrantedOnce(standardBotPermissions(), row, services);
  }
  if (row === undefined) return Effect.succeed(HOLDS_NOTHING);
  // A bot it does not know holds nothing, a once-grant included.
  return services.grants.value
    .effective(row.botId)
    .pipe(
      Effect.flatMap((held) =>
        held === undefined ? Effect.succeed(HOLDS_NOTHING) : withGrantedOnce(held, row, services),
      ),
    );
};

/**
 * Whether the run may ask its owner for what it lacks: its bot's preset allows asking, the
 * request is not a scheduled or webhook one, and it runs in a side chat, not the bound thread.
 */
export const runRequestable = Effect.fn("groupChatGate.runRequestable")(function* (
  held: Pick<Held, "requestable">,
  row: ChatBotStore.StoredDelivery | undefined,
  services: GroupChatGateServices,
) {
  if (
    !held.requestable ||
    row === undefined ||
    row.envelope.trigger.kind === "schedule" ||
    row.envelope.continuation?.outcome === "denied"
  ) {
    return false;
  }
  return Option.isNone(services.deliveries)
    ? true
    : yield* mayRequestPermission(row, services.projections);
});

/** What the run's bot holds now and whether it may ask for more, for listing its tools. */
export const groupChatRunNow = (
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) =>
  deliveryOf(scope, services).pipe(
    Effect.flatMap((row) =>
      groupRunHeld(row, services).pipe(
        Effect.flatMap(({ held, ownerAsked }) =>
          runRequestable(held, row, services).pipe(
            Effect.map((requestable) => ({ held, requestable, ownerAsked })),
          ),
        ),
      ),
    ),
  );

/**
 * A continuation also holds what its owner granted for this once, within this environment's
 * machine ceiling again or allowed once past it here (the permissions design §7.8, §7.9). It lives on the delivery, so it ends with it: every
 * call of the continuation and its subtree reads it, and a closed delivery is refused first.
 */
const withGrantedOnce = Effect.fn("groupChatGate.withGrantedOnce")(function* (
  held: Held,
  row: ChatBotStore.StoredDelivery | undefined,
  services: GroupChatGateServices,
): Effect.fn.Return<Held> {
  const once = row?.envelope.continuation?.grantedOnce ?? [];
  if (once.length === 0 || row === undefined) return held;
  const ceiling = Option.isNone(services.grants)
    ? DEFAULT_CHAT_BOT_MACHINE_CEILING
    : (yield* services.grants.value.ceiling).ceiling;
  const capped = new Set(ceiling.fwai);
  // Past the ceiling only what the owner allowed once on this environment, never the relay alone.
  const allowed = Option.isNone(services.grants)
    ? new Set<FwaiPermissionId>()
    : yield* services.grants.value.onceAllowed(row);
  const grantable = (id: FwaiPermissionId) => FWAI_PERMISSIONS[id].bot === "grantable";
  return {
    ...held,
    fwai: new Set([
      ...held.fwai,
      ...once.filter(
        (id) => id.startsWith("fwai.") && grantable(id) && (capped.has(id) || allowed.has(id)),
      ),
    ]),
    chat: new Set([
      ...held.chat,
      ...once.filter((id): id is ChatGroupPermission => id.startsWith("chat.") && grantable(id)),
    ]),
  };
});

const GROUP_RUN_NOW_REFUSAL =
  "A run started from a group chat may only run this AI's own group scheduled tasks that whoever asked made, or any of them when the AI's owner asked.";

/**
 * In a group run, `run_scheduled_task_now` runs only a task of this bot's group (the permissions
 * design §3 K), never the owner's own: from the request's own run, which no schedule woke, and
 * for a task whoever asked made, or any for the bot's owner. The gate then checks the bot may
 * manage the group's tasks, and the run mode.
 */
const groupRunNowCheck = Effect.fn("groupChatGate.groupRunNowCheck")(function* (
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  row: ChatBotStore.StoredDelivery | undefined,
  services: GroupChatGateServices,
) {
  const place = {
    groupChat: true,
    subagent: scope.thread?.subagent === true,
    mainRun: scope.fwaiRun?.botDeliveryId !== undefined,
  };
  if (
    row === undefined ||
    groupRunNowCallerRefused(place, row.envelope.trigger.kind === "schedule")
  ) {
    return GROUP_RUN_NOW_CALLER_REFUSAL;
  }
  const taskId = typeof args.taskId === "string" ? args.taskId.trim() : undefined;
  if (taskId === undefined || Option.isNone(services.scheduleHook)) return GROUP_RUN_NOW_REFUSAL;
  const binding = yield* services.scheduleHook.value.binding(taskId);
  if (binding === undefined || binding.botId !== row.botId) return GROUP_RUN_NOW_REFUSAL;
  const bots = Option.isNone(services.deliveries) ? [] : yield* services.deliveries.value.bots;
  const owner = bots.find((bot) => bot.id === row.botId)?.ownerUserId;
  const asker = row.envelope.rootUser.userId;
  return asker === binding.creatorUserId || (owner !== undefined && asker === owner)
    ? undefined
    : GROUP_RUN_NOW_REFUSAL;
});

/**
 * Runs the group's task itself: upstream's handler checks the calling thread runs in full access,
 * which says nothing to a group run its owner approved.
 */
const groupRunNow = Effect.fn("groupChatGate.groupRunNow")(function* (
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) {
  if (Option.isNone(services.scheduledTasks) || typeof args.taskId !== "string") {
    return refusal(GROUP_RUN_NOW_REFUSAL);
  }
  const ran = yield* services.scheduledTasks.value
    .runNow({ id: ScheduledTaskId.make(args.taskId.trim()) })
    .pipe(Effect.result);
  if (ran._tag === "Failure") return refusal(ran.failure.message);
  const { task, threadId } = ran.success;
  return success({
    taskId: task.id,
    threadId,
    ...(threadId === null ? {} : { link: McpInvocationContext.threadLinkFor(scope, threadId) }),
    lastRunStatus:
      task.lastRunQueued && task.lastRunStatus === "succeeded" ? "running" : task.lastRunStatus,
    ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
    lastRunError: task.lastRunError,
    runCount: task.runCount,
    nextRunAt: task.nextRunAt,
  });
});

/**
 * Hides what `groupChatOffers` does not offer, refuses or asks the owner before what the bot does
 * not hold now, and checks the arguments of the rest.
 */
export const groupChatTool =
  (services: GroupChatGateServices) =>
  <Options extends Parameters<McpServer.McpServer["Service"]["addTool"]>[0]>(
    options: Options,
  ): Options => {
    const name = options.tool.name;
    // Only reads the table and the caller's own standing: every caller may look it up.
    if (name === FWAI_TOOL_PERMISSIONS_TOOL) return options;
    const own = Context.getOrUndefined(options.annotations, McpSchema.EnabledWhen);
    // Never offered to a thread, so never to a group chat run either: only the run mode applies.
    if (
      own === McpInvocationContext.hiddenFromThreads ||
      own === McpInvocationContext.linkedCallersOnly
    ) {
      return {
        ...options,
        handle: Effect.fnUntraced(function* (payload) {
          const scope = Option.getOrUndefined(
            yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
          );
          return yield* ModeGate.modeGatedCall(name, payload, scope, services, (cleared) =>
            options.handle(cleared as typeof payload),
          );
        }),
      };
    }
    // The plugin tools' and the agent window's own already leave group chat runs out; kept by reference for budgets.
    const enabledWhen: typeof own =
      GROUP_CHAT_ENABLED_BY_TOOL.get(name) ??
      (own !== undefined && (PLUGIN_TOOL_ENABLED.has(own) || OWN_THREAD_ONLY.has(own))
        ? own
        : (client) => groupChatOffers(name, currentScope()) && (own === undefined || own(client)));
    return {
      ...options,
      annotations: Context.add(options.annotations, McpSchema.EnabledWhen, enabledWhen),
      handle: Effect.fnUntraced(function* (payload) {
        const scope = Option.getOrUndefined(
          yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
        );
        if (!groupChatOffers(name, scope)) return refusal(GROUP_CHAT_REFUSAL);
        const queued = yield* queuedRunRefusal(name, record(payload), scope, services.projections);
        if (queued !== undefined) return refusal(queued);
        if (isGroupChatCaller(scope)) {
          const raw = record(payload) ?? {};
          // A tool outside the permission table is never a group run's, whatever its arguments.
          const rule = toolPermissionRule(name);
          if (rule === undefined || rule.outsideIam === true) return refusal(GROUP_CHAT_REFUSAL);
          // The group's schedule tools never reach upstream's webhooks, and say so themselves.
          if (GROUP_SCHEDULE_TOOLS.has(name)) {
            if (name === "schedule_task" && ownerOnlySchedule(payload)) {
              return refusal(GROUP_SCHEDULE_OWNER_REFUSAL);
            }
          } else {
            // Before the arguments are decoded: no bot may ever hold what this call needs.
            const facts = yield* botCallFacts(name, raw, services);
            const never = botNeverPermission(name, raw, facts);
            if (never !== undefined) return refusal(botNeverRefusal(never));
          }
        }
        // Every principal's call then runs as its modes say (the permissions design §7d).
        const modeGated = (allowed: unknown) =>
          ModeGate.modeGatedCall(name, allowed, scope, services, (cleared) =>
            options.handle(cleared as typeof payload),
          );
        if (scope !== undefined && CollaboratorGate.isOtherAccountRun(scope)) {
          const gated = (checked: unknown) =>
            CollaboratorGate.collaboratorCall(name, checked, scope, services, modeGated);
          // A group chat's tasks are refused by name first, then the account's reach applies.
          return name === "list_scheduled_tasks" || name in SCHEDULE_TASK_ARGUMENT
            ? yield* otherAccountSchedule(name, payload, services, gated)
            : yield* gated(payload);
        }
        if (scope === undefined || !isGroupChatCaller(scope)) return yield* modeGated(payload);
        const row = yield* deliveryOf(scope, services);
        // A request that ended, or one this environment does not hold, does nothing more.
        if (
          Option.isSome(services.deliveries) &&
          (row === undefined || !ChatBotStore.OPEN_STATES.includes(row.state))
        ) {
          return refusal(DELIVERY_ENDED_REFUSAL);
        }
        // The bot's owner asked for this themselves: the bot holds whatever this environment lets
        // any of its group AIs hold, and only what their own full-access thread confirms asks.
        const { held, ownerAsked } = yield* groupRunHeld(row, services);
        const deniedFor = Effect.fn("groupChatGate.deniedFor")(function* (
          missing: ReadonlyArray<FwaiPermissionId>,
          args: Record<string, unknown>,
        ) {
          return permissionDeniedResult(
            permissionDenied(name, args, missing, {
              requestable: yield* runRequestable(held, row, services),
              subagent: scope.thread?.subagent === true,
              snoozed: held.snoozed,
            }),
          );
        });
        if (name === "fwai_permission_request" && Option.isSome(services.deliveries)) {
          if (!(yield* mayRequestPermission(row, services.projections))) {
            return refusal(BOUND_THREAD_ASK_REFUSAL);
          }
        }
        // What the bot lacks is told before its arguments are checked (the permissions design
        // §7a.2), so a call it may not make teaches nothing about the tool's arguments.
        {
          // A hard rule refuses whatever the bot holds: never told to ask for what cannot help.
          const never = yield* hardRuleRefusal(
            name,
            raw0(payload),
            scope,
            row,
            services.projections,
          );
          if (never !== undefined) return refusal(never);
          const rawFacts = yield* gateCallFacts(name, raw0(payload), scope, services);
          const early = groupChatDecision(name, raw0(payload), scope, held, rawFacts, {
            ownerAsked,
          });
          if (early.kind === "denied") return yield* deniedFor(early.missing, raw0(payload));
          // A call naming no action it can resolve, of a tool the bot holds no way of calling:
          // what it lacks, not how to call it.
          if (early.kind === "refuse" && early.unresolved === true) {
            const lacks = groupChatToolMissing(name, held);
            if (lacks !== undefined && lacks.length > 0) {
              return yield* deniedFor(lacks, raw0(payload));
            }
          }
        }
        const checked = yield* checkGroupChatArguments(name, payload, scope, services);
        if ("refused" in checked) return refusal(checked.refused);
        const args = record(checked.payload) ?? {};
        const forbidden = yield* hardRuleRefusal(name, args, scope, row, services.projections);
        if (forbidden !== undefined) return refusal(forbidden);
        if (name === "run_scheduled_task_now") {
          const refused = yield* groupRunNowCheck(args, scope, row, services);
          if (refused !== undefined) return refusal(refused);
        }
        const facts = yield* gateCallFacts(name, args, scope, services);
        // An action or value the table does not know is a mistake to fix, not one to ask about.
        if (
          !GROUP_SCHEDULE_TOOLS.has(name) &&
          requiredPermissions(name, args, facts) === undefined
        ) {
          return refusal(INVALID_CALL(name));
        }
        const modes = yield* ModeGate.callerModes(scope, services);
        const unreadable = modes === "unreadable";
        // Modes that failed to read run only what plan mode with nobody there would run.
        const decision = groupChatDecision(name, args, scope, held, facts, {
          interactionMode: unreadable ? "plan" : modes?.interactionMode,
          unattended:
            unreadable || row?.envelope.trigger.kind === "schedule" || modes?.unattended === true,
          ownerAsked,
        });
        if (decision.kind === "refuse")
          return refusal(unreadable ? CANNOT_ASK_TEXT : decision.text);
        if (decision.kind === "denied") return yield* deniedFor(decision.missing, args);
        const asked = decision.kind === "ask";
        const ownerApproved = ownerAsked || asked;
        // Unasked, an owner's call stands in for full access only where full access is allowed.
        const modeConfirmed =
          asked ||
          (ownerAsked && ownerAskedRuntimeMode(scope.runtimeModeCeiling) === "full-access");
        // Held only where a card inside the call (its push hooks) may end it with a retry: the
        // retry finds the owner's approval still there and asks no third card. Elsewhere a held
        // approval would let a concurrent identical call ride it.
        const hold = asked && opensInnerCard(name);
        const confirm = {
          tool: name,
          args,
          permissions: groupCallPermissions(name, args, facts),
          requester: groupRequester(row),
          need: approvalNeed(name, args, reachTarget(name, ownReach(name, args), scope)),
          hold,
        };
        if (asked) {
          const outcome = yield* confirmCall(confirm);
          if (outcome !== "approved") {
            return refusal(ownerAnswerText(outcome, ownerApprovalSubject(name, args)));
          }
        }
        if (GROUP_SCHEDULE_TOOLS.has(name)) {
          const scheduled = groupSchedule(name, checked.payload, scope, services);
          return yield* hold ? withHeldApproval(confirm, scheduled) : scheduled;
        }
        if (name === "run_scheduled_task_now") return yield* groupRunNow(args, scope, services);
        const handled = options
          .handle(checked.payload as typeof payload)
          .pipe(
            Effect.provideService(GroupOwnerApproved, ownerApproved),
            Effect.provideService(ModeCleared, { confirmed: modeConfirmed }),
          );
        const result = yield* hold ? withHeldApproval(confirm, handled) : handled;
        const delivery = scope.fwaiRun?.originBotDeliveryId;
        if (name === "preview_open" && delivery !== undefined) {
          rememberTab(delivery, scope.thread?.threadId, result);
        }
        if (name === "preview_snapshot" && delivery !== undefined) {
          const screenshotPath = record(record(result)?.structuredContent)?.screenshotPath;
          if (record(result)?.isError !== true && typeof screenshotPath === "string") {
            rememberScreenshot(delivery, screenshotPath);
          }
        }
        return result;
      }),
    };
  };
