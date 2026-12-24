// fwai: what a run a group chat started may call unasked. Listing and calling both go through
// `groupChatTool`, which toolRegistration's gate puts on every tool. A call the group list does not
// cover (another tool, another thread, project, repository or environment) waits for the bot
// owner's approval instead (groupChatApproval.ts).
import {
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
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";

import * as ChatBotContent from "../../chatBot/ChatBotContent.ts";
import * as ChatBotSchedules from "../../chatBot/ChatBotSchedules.ts";
import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import { deliveryTabIds, rememberDeliveryTab } from "../../chatBot/chatBotDeliveryTabs.ts";
import { rememberScreenshot } from "../../chatBot/chatBotScreenshots.ts";
import { GROUP_SCHEDULE_TOOLS } from "../../chatBot/groupScheduleTools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as CollaboratorGate from "./collaboratorGate.ts";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { isGroupChatCaller } from "./chatBotCaller.ts";
import { GROUP_SECRET_CARD_REFUSAL, GroupOwnerApproved } from "./callerRun.ts";
import * as GroupChatApproval from "./groupChatApproval.ts";

/**
 * All a group chat run may use unasked (the owner's own @ too, and every thread that came of it):
 * work in this thread only, nothing that outlives the delivery (PR watches) or merges. Any other
 * tool, upstream's later ones included, waits for the owner unless the bot has full access.
 * Internal names.
 */
export const GROUP_CHAT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "tool_search",
  "tool_call",
  "t3_background_wait",
  "t3_submit_output",
  "send_to_user",
  "t3_worktree_handoff",
  "t3_worktree_list",
  "t3_worktree_status",
  "preview_open",
  "preview_navigate",
  "preview_snapshot",
  "preview_act",
  "preview_evaluate",
  "preview_wait_for",
  "preview_resize",
  "preview_set_appearance",
  "preview_status",
  "preview_dialog",
  "preview_recording_start",
  "preview_recording_stop",
  "t3_preview_close",
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
  "pull_request_create",
  "pull_request_list",
  "pull_request_read",
  "pull_request_update",
  "pull_request_review",
  "pull_request_respond",
  "read_pull_request_guide",
  "list_thread_pull_requests",
  "ci_logs",
  "ci_rerun",
  "create_issue",
  "read_issue",
  "list_issues",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  "fwai_chat_mention",
  "fwai_chat_history",
  "fwai_chat_attachment",
  "fwai_chat_attach",
  "fwai_chat_resolve",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
]);

/**
 * The group's own scheduled tasks: never a delegated child's, and handled by
 * ChatBotSchedules, which keeps them to the bot's thread and the member who made them.
 */
export { GROUP_SCHEDULE_TOOLS };

/**
 * Unasked only under full access: a browser or device acts with the host's own rights (a page can
 * be handed any local file), and these write outside the machine (or push, running its hooks).
 * Below full access the owner is asked first.
 */
const FULL_ACCESS_ONLY: ReadonlySet<string> = new Set([
  ...[...GROUP_CHAT_TOOLS].filter(
    (name) =>
      name.startsWith("preview_") || name.startsWith("t3_preview_") || name.startsWith("device_"),
  ),
  "pull_request_create",
  "pull_request_update",
  "pull_request_review",
  "pull_request_respond",
  "ci_rerun",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
]);

/** Tools only a group chat run is offered; `fwai_chat_mention` only its own thread's run. */
const GROUP_CHAT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "fwai_chat_mention",
  "fwai_chat_history",
  "fwai_chat_attachment",
  "fwai_chat_attach",
  "fwai_chat_resolve",
]);

/**
 * They shape the delivery's reply, or what the group sees of the bot's earlier ones: only its own
 * run in the bound thread, never a delegated task.
 */
export const GROUP_CHAT_MAIN_RUN_ONLY: ReadonlySet<string> = new Set([
  "fwai_chat_mention",
  "fwai_chat_attach",
  "fwai_chat_resolve",
]);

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
  ...[...GROUP_CHAT_TOOLS].filter((name) => name.startsWith("preview_") && name !== "preview_open"),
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

const GROUP_CHAT_REFUSAL =
  "A run started from a group chat may only use tools for work in this thread; this one is not available here.";

/** `EnabledWhen` of `fwai_chat_history`: only a group chat run is offered it. */
const groupChatHistoryEnabled = (): boolean => groupChatOffers("fwai_chat_history", currentScope());
/** `EnabledWhen` of `fwai_chat_attachment`: like `fwai_chat_history`, subagents included. */
const groupChatAttachmentEnabled = (): boolean =>
  groupChatOffers("fwai_chat_attachment", currentScope());
/** `EnabledWhen` of `fwai_chat_mention`: only the delivery's own run in its bound thread. */
const groupChatMentionEnabled = (): boolean => groupChatOffers("fwai_chat_mention", currentScope());
/** `EnabledWhen` of `fwai_chat_attach`: like `fwai_chat_mention`. */
const groupChatAttachEnabled = (): boolean => groupChatOffers("fwai_chat_attach", currentScope());
/** `EnabledWhen` of `fwai_chat_resolve`: like `fwai_chat_mention`. */
const groupChatResolveEnabled = (): boolean => groupChatOffers("fwai_chat_resolve", currentScope());

/** Each group chat tool's own `EnabledWhen`, kept by reference so budgets can leave them out. */
const GROUP_CHAT_ENABLED_BY_TOOL: ReadonlyMap<string, () => boolean> = new Map([
  ["fwai_chat_history", groupChatHistoryEnabled],
  ["fwai_chat_attachment", groupChatAttachmentEnabled],
  ["fwai_chat_mention", groupChatMentionEnabled],
  ["fwai_chat_attach", groupChatAttachEnabled],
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

/** Whether the request's caller may see `name`, on top of the tool's own `EnabledWhen`. */
export const groupChatOffers = (
  name: string,
  scope: McpInvocationContext.McpInvocationScope | undefined,
): boolean => {
  if (!isGroupChatCaller(scope)) return !GROUP_CHAT_ONLY_TOOLS.has(name);
  if (GROUP_CHAT_MAIN_RUN_ONLY.has(name)) {
    return scope?.thread?.subagent !== true && scope?.fwaiRun?.botDeliveryId !== undefined;
  }
  if (GROUP_SCHEDULE_TOOLS.has(name)) return scope?.thread?.subagent !== true;
  return true;
};

export interface GroupChatGateServices extends CollaboratorGate.CollaboratorGateServices {
  readonly projects: Option.Option<ProjectStore.ProjectStoreV2["Service"]>;
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly path: Option.Option<Path.Path>;
  readonly schedules: Option.Option<ChatBotSchedules.ChatBotSchedules["Service"]>;
  readonly deliveries: Option.Option<ChatBotStore.ChatBotStore["Service"]>;
  /** Where the owner's answer arrives; read with the registration, as `withClientInput` does. */
  readonly sessions: Option.Option<McpProviderSessions.McpProviderSessions["Service"]>;
}

export const groupChatGateServices = Effect.gen(function* () {
  return {
    projects: yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
    fileSystem: yield* Effect.serviceOption(FileSystem.FileSystem),
    path: yield* Effect.serviceOption(Path.Path),
    schedules: yield* Effect.serviceOption(ChatBotSchedules.ChatBotSchedules),
    deliveries: yield* Effect.serviceOption(ChatBotStore.ChatBotStore),
    sessions: yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
    projections: yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
    content: yield* Effect.serviceOption(ChatBotContent.ChatBotContent),
    scheduledTasks: yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService),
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

/**
 * Off the group list, yet work in this thread only: what full access lets a group run do
 * unasked besides commands. Anything else, upstream's later tools included, asks the owner.
 */
const FULL_ACCESS_IN_THREAD: ReadonlySet<string> = new Set([
  "html_preview",
  "html_render",
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "pull_request_merge",
  "write_pull_request_guides",
  "t3_attachment_prepare_upload",
  "t3_attachment_discard",
]);

const THREAD_KEY = /threadIds?$/iu;
const PROJECT_KEY = /projectIds?$/iu;
const ELSEWHERE_KEY = /^(environmentIds?|peerIds?|allProjects)$/iu;
const NESTING_MAX = 6;

/** A thread or project argument that names another one; strings and arrays of them. */
const namesOther = (value: unknown, own: string | null | undefined) =>
  (Array.isArray(value) ? value : [value]).some(
    (item) => item !== undefined && item !== null && item !== false && item !== own,
  );

/**
 * Arguments that reach past this thread, at any depth: another environment, peer, thread or
 * project, every project, or, for forge tools, a repository named by url, repository or host.
 */
const reachesElsewhere = (
  name: string,
  value: unknown,
  scope: McpInvocationContext.McpInvocationScope,
  depth = 0,
): boolean => {
  if (depth > NESTING_MAX) return true;
  if (Array.isArray(value)) {
    return value.some((item) => reachesElsewhere(name, item, scope, depth + 1));
  }
  // `delegate_task` takes its target as JSON text from some providers.
  const args = targetOf(value);
  if (args === undefined) return false;
  return Object.entries(args).some(([key, entry]) => {
    if (entry === undefined) return false;
    if (ELSEWHERE_KEY.test(key)) return entry !== false;
    if (THREAD_KEY.test(key)) return namesOther(entry, scope.thread?.threadId);
    if (PROJECT_KEY.test(key)) return namesOther(entry, scope.fwaiRun?.groupChat?.projectId);
    if (isForgeTool(name) && (FOREIGN_TARGET_KEYS as ReadonlyArray<string>).includes(key)) {
      return true;
    }
    return typeof entry === "object" || (key === "target" && typeof entry === "string")
      ? reachesElsewhere(name, entry, scope, depth + 1)
      : false;
  });
};

/**
 * Whether the owner is asked first. Always: the vault typed into a page, and anything past this
 * thread. Below full access: tools off the group list and those that need full access. With it:
 * tools off the group list but for the few that stay in this thread.
 */
export const asksOwner = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  fullAccess: boolean,
): boolean => {
  if (
    (name === "preview_act" && args.secretRef !== undefined) ||
    reachesElsewhere(name, args, scope)
  ) {
    return true;
  }
  if (GROUP_CHAT_TOOLS.has(name)) {
    return (
      !fullAccess &&
      FULL_ACCESS_ONLY.has(name) &&
      scope.fwaiRun?.groupChat?.runtimeMode !== "full-access"
    );
  }
  return !(fullAccess && FULL_ACCESS_IN_THREAD.has(name));
};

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
    if (args.tabId === undefined)
      return { payload: { ...args, reuseExistingTab: false } } as Checked;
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
    if (args.tabId !== undefined) {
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
  if (ISSUE_PROJECT_TOOLS.has(name) && args.projectId === undefined) {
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

export const GROUP_SCHEDULE_OWNER_REFUSAL =
  "A group chat's scheduled task keeps its AI's model and workspace, and only the environment's owner sees or rotates its webhook.";

/** `schedule_task` fields and actions only the owner's own runs use. */
const ownerOnlySchedule = (payload: unknown) => {
  const args = record(payload) ?? {};
  return (
    (args.action !== undefined && args.action !== "save") ||
    args.modelSelection !== undefined ||
    args.workspace !== undefined ||
    args.deliveryId !== undefined
  );
};

/** A group run's schedule tools, answered by ChatBotSchedules instead of upstream's handlers. */
const groupSchedule = Effect.fn("groupChatGate.groupSchedule")(function* (
  name: string,
  payload: unknown,
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) {
  if (Option.isNone(services.schedules)) return refusal(GROUP_CHAT_REFUSAL);
  if (name === "schedule_task" && ownerOnlySchedule(payload)) {
    return refusal(GROUP_SCHEDULE_OWNER_REFUSAL);
  }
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
const deliveryOf = (
  scope: McpInvocationContext.McpInvocationScope,
  services: GroupChatGateServices,
) => {
  const deliveryId = scope.fwaiRun?.originBotDeliveryId;
  return deliveryId === undefined || Option.isNone(services.deliveries)
    ? Effect.undefined
    : services.deliveries.value.get(deliveryId);
};

/**
 * Hides what `groupChatOffers` does not offer, asks the owner before what the group list does not
 * cover, and checks the arguments of the rest.
 */
export const groupChatTool =
  (services: GroupChatGateServices) =>
  <Options extends Parameters<McpServer.McpServer["Service"]["addTool"]>[0]>(
    options: Options,
  ): Options => {
    const name = options.tool.name;
    const own = Context.getOrUndefined(options.annotations, McpSchema.EnabledWhen);
    // Never offered to a thread, so never to a group chat run either; kept as is.
    if (
      own === McpInvocationContext.hiddenFromThreads ||
      own === McpInvocationContext.linkedCallersOnly
    )
      return options;
    const enabledWhen: typeof own =
      GROUP_CHAT_ENABLED_BY_TOOL.get(name) ??
      ((client) => groupChatOffers(name, currentScope()) && (own === undefined || own(client)));
    return {
      ...options,
      annotations: Context.add(options.annotations, McpSchema.EnabledWhen, enabledWhen),
      handle: Effect.fnUntraced(function* (payload) {
        const scope = Option.getOrUndefined(
          yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
        );
        if (!groupChatOffers(name, scope)) return refusal(GROUP_CHAT_REFUSAL);
        if (scope !== undefined && CollaboratorGate.isOtherAccountRun(scope)) {
          const gated = (checked: unknown) =>
            CollaboratorGate.collaboratorCall(name, checked, scope, services, (allowed) =>
              options.handle(allowed as typeof payload),
            );
          // A group chat's tasks are refused by name first, then the account's reach applies.
          return name === "list_scheduled_tasks" || name in SCHEDULE_TASK_ARGUMENT
            ? yield* otherAccountSchedule(name, payload, services, gated)
            : yield* gated(payload);
        }
        if (scope === undefined || !isGroupChatCaller(scope)) return yield* options.handle(payload);
        const checked = yield* checkGroupChatArguments(name, payload, scope, services);
        if ("refused" in checked) return refusal(checked.refused);
        const args = record(checked.payload) ?? {};
        const row = yield* deliveryOf(scope, services);
        const asked = asksOwner(name, args, scope, row?.envelope.bot.policy.fullAccess === true);
        let approvedKey: string | undefined;
        if (asked) {
          // The gate wraps what `withClientInput` already wrapped, so it asks with its own.
          const owner = yield* GroupChatApproval.askOwner(
            name,
            args,
            scope,
            row,
            Option.getOrUndefined(services.sessions),
          );
          // A sessionless client gets the question as this call's answer.
          if (owner.inputRequired !== undefined) return owner.inputRequired;
          approvedKey = owner.approvedKey;
          if (owner.answer !== "approved") {
            return refusal(
              GroupChatApproval.ownerAnswerText(
                owner.answer,
                name,
                GroupChatApproval.ownerApprovalSubject(name, args),
              ),
            );
          }
        }
        if (GROUP_SCHEDULE_TOOLS.has(name)) {
          return yield* groupSchedule(name, checked.payload, scope, services);
        }
        const result = yield* options
          .handle(checked.payload as typeof payload)
          .pipe(
            Effect.provideService(GroupOwnerApproved, asked),
            GroupChatApproval.followApproval(approvedKey),
          );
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
