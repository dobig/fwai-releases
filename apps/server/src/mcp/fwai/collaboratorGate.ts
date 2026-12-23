// fwai: a run another account started here drives only its own thread and the subagents it
// delegated, reads those and threads shared with that account, and never reaches group chat
// content. Thread ids in arguments are checked before the tool runs; lists in results are cut.
import { activeThreadShares, ThreadId } from "@t3tools/contracts";
import { FWAI_CHAT_ACCOUNT_TOOLS, FWAI_OWNER_OPS_TOOLS } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import { isGroupChatCaller } from "./chatBotCaller.ts";

/** Threads no other account may reach whatever their shares; absent, none are held back. */
export interface HeldBackThreads {
  readonly among: (threadIds: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>>;
}

export interface CollaboratorGateServices {
  readonly projections: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
  readonly content: Option.Option<HeldBackThreads>;
  readonly scheduledTasks: Option.Option<ScheduledTaskService.ScheduledTaskService["Service"]>;
}

export const COLLABORATOR_THREAD_REFUSAL =
  "This run acts for another account: it may change only its own thread and the subagents it delegated, and read threads shared with it.";

export const COLLABORATOR_TOOL_REFUSAL =
  "This run acts for another account and cannot use this tool; the environment's owner can.";

/** A run another account started here; a group chat's runs have their own gate. */
export const isOtherAccountRun = (scope: McpInvocationContext.McpInvocationScope | undefined) =>
  scope?.fwaiRun?.actingAccountId !== undefined && !isGroupChatCaller(scope);

/**
 * fwai's tools that act for the owner on the whole environment or account: link groups, projects,
 * workflow definitions, thread copies to the account's other environments.
 */
const OWNER_ENVIRONMENT_TOOLS: ReadonlySet<string> = new Set([
  "fwai_link_group",
  "fwai_project_from_thread",
  "fwai_project_layout_commands",
  "fwai_project_publish",
  "fwai_thread_copy",
  "fwai_workflow_definitions",
]);

/**
 * Tools that act as the owner rather than on a thread: the owner's agent, shares, settings,
 * providers, accounts, environments, clients and saved connections, desktop, Connect, chat and
 * ops, new top-level threads (a collaborator cannot see or stop them), rewinds, and the rest above.
 */
const isRefusedTool = (name: string) =>
  name.startsWith("fwai_agent_") ||
  name.startsWith("fwai_client_preferences_") ||
  name.startsWith("fwai_provider_") ||
  name === "fwai_vault" ||
  name === "fwai_credentials" ||
  name === "fwai_desktop" ||
  name === "fwai_desktop_app" ||
  name === "fwai_desktop_browser" ||
  name === "fwai_client_connections" ||
  name === "fwai_current_client" ||
  name === "fwai_cloud_environment" ||
  name === "fwai_account_environments" ||
  name === "fwai_connect" ||
  name === "fwai_personal_agent" ||
  name === "fwai_local_device" ||
  name === "fwai_local_device_settings" ||
  name === "fwai_usage" ||
  name === "fwai_gateway" ||
  name.startsWith("fwai_group_") ||
  name.startsWith("fwai_sync_") ||
  OWNER_ENVIRONMENT_TOOLS.has(name) ||
  FWAI_OWNER_OPS_TOOLS.has(name) ||
  FWAI_CHAT_ACCOUNT_TOOLS.has(name) ||
  name === "fwai_thread_shares" ||
  name === "fwai_thread_rollback" ||
  name === "fwai_privacy_consent" ||
  name === "fwai_issue_update" ||
  name === "t3_thread_organize" ||
  name === "t3_thread_launch" ||
  name === "create_threads" ||
  name === "fwai_settings_read" ||
  name === "fwai_settings_update" ||
  name === "fwai_keybindings";

/** Tools that only read the threads they name; a shared thread is enough for these. */
const READ_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_wait",
]);

/** Argument keys that name a thread. */
const THREAD_KEY = /threadIds?$/i;
/** Tools that name a scheduled task by id, and the argument naming it. */
const SCHEDULED_TASK_ARGUMENT: Readonly<Record<string, string>> = {
  schedule_task: "scheduledTaskId",
  delete_scheduled_task: "scheduledTaskId",
  run_scheduled_task_now: "taskId",
};
/** How many subagent hops a delegated thread may sit below the calling thread. */
const MAX_DEPTH = 8;
const MAX_NESTING = 6;

type Reach = "own" | "shared" | "none";
const readable = (reach: Reach) => reach !== "none";
const drivable = (reach: Reach) => reach === "own";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const trimmed = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? [value.trim()] : [];

/** Every thread id an argument names, trimmed, at any depth. */
function threadIdsIn(value: unknown, depth = 0): ReadonlyArray<string> {
  if (depth > MAX_NESTING) return [];
  if (Array.isArray(value)) return value.flatMap((item) => threadIdsIn(item, depth + 1));
  const fields = record(value);
  if (fields === undefined) return [];
  return Object.entries(fields).flatMap(([key, item]) => {
    if (THREAD_KEY.test(key)) return (Array.isArray(item) ? item : [item]).flatMap(trimmed);
    return typeof item === "object" ? threadIdsIn(item, depth + 1) : [];
  });
}

/**
 * The threads a list entry is about: a thread or search match by `threadId`, a scheduled task by
 * `boundThreadId`, a context transfer by both ends. Parents, senders and sources of messages are
 * context, not the entry; null when the entry names none.
 */
const subjectsOf = (entry: unknown): ReadonlyArray<string | null> | undefined => {
  const fields = record(entry);
  if (fields === undefined) return undefined;
  if ("threadId" in fields) return trimmed(fields.threadId);
  if ("boundThreadId" in fields) {
    return fields.boundThreadId === null ? [null] : trimmed(fields.boundThreadId);
  }
  if ("sourceThreadId" in fields && "targetThreadId" in fields) {
    return [...trimmed(fields.sourceThreadId), ...trimmed(fields.targetThreadId)];
  }
  return undefined;
};

function subjectIdsIn(value: unknown, depth = 0): ReadonlyArray<string> {
  if (depth > MAX_NESTING) return [];
  if (Array.isArray(value)) {
    return value.flatMap((entry) => [
      ...(subjectsOf(entry) ?? []).filter((id): id is string => id !== null),
      ...subjectIdsIn(entry, depth + 1),
    ]);
  }
  const fields = record(value);
  return fields === undefined
    ? []
    : Object.values(fields).flatMap((item) => subjectIdsIn(item, depth + 1));
}

const refusal = (text: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });

const success = (structuredContent: unknown) =>
  new McpSchema.CallToolResult({
    isError: false,
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  });

/**
 * How far one call reaches each thread, decided once per id: its own thread, or one whose parents
 * lead to it through subagents only, is its own; a thread with a live share to the acting account
 * is shared; a thread holding group chat content is out of reach either way.
 */
const makeReach = (
  scope: McpInvocationContext.McpInvocationScope,
  services: CollaboratorGateServices,
) => {
  const caller = scope.thread?.threadId.trim();
  const account = scope.fwaiRun?.actingAccountId;
  const decided = new Map<string, Reach>();
  const read = (id: string) =>
    Option.isNone(services.projections)
      ? Effect.succeed(null)
      : services.projections.value.getThreadRecords(ThreadId.make(id), []).pipe(
          Effect.map(({ thread }) => (thread.deletedAt === null ? thread : null)),
          Effect.orElseSucceed(() => null),
        );
  const reachOf = Effect.fn("collaboratorGate.reachOf")(function* (threadId: string) {
    if (threadId === caller) return "own" as const;
    const thread = yield* read(threadId);
    if (thread === null) return "none" as const;
    let current = thread;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const parent = current.lineage.parentThreadId?.trim();
      if (current.lineage.relationshipToParent !== "subagent" || parent === undefined) break;
      if (parent === caller) return "own" as const;
      const next = yield* read(parent);
      if (next === null) break;
      current = next;
    }
    return activeThreadShares(thread.shares).some(
      (share) => share.target.kind === "account" && share.target.id === account,
    )
      ? ("shared" as const)
      : ("none" as const);
  });
  return Effect.fn("collaboratorGate.reach")(function* (threadIds: ReadonlyArray<string>) {
    const pending = [...new Set(threadIds.map((id) => id.trim()))].filter((id) => !decided.has(id));
    if (pending.length > 0) {
      const held = Option.isNone(services.content)
        ? new Set<string>()
        : yield* services.content.value.among(pending);
      for (const id of pending) decided.set(id, held.has(id) ? "none" : yield* reachOf(id));
    }
    return (id: string): Reach => decided.get(id.trim()) ?? "none";
  });
};

/** Drops list entries about a thread the account may not read, at any depth. */
const filterResult = Effect.fn("collaboratorGate.filterResult")(function* (
  value: unknown,
  reachAmong: (ids: ReadonlyArray<string>) => Effect.Effect<(id: string) => Reach>,
) {
  const reach = yield* reachAmong(subjectIdsIn(value));
  // A scheduled task bound to no thread starts the owner's own threads; hidden too.
  const keep = (entry: unknown) =>
    (subjectsOf(entry) ?? []).every((id) => id !== null && readable(reach(id)));
  const walk = (item: unknown, depth: number): unknown => {
    if (depth > MAX_NESTING) return item;
    if (Array.isArray(item)) return item.filter(keep).map((entry) => walk(entry, depth + 1));
    const fields = record(item);
    if (fields === undefined) return item;
    return Object.fromEntries(
      Object.entries(fields).map(([key, entry]) => [key, walk(entry, depth + 1)]),
    );
  };
  return walk(value, 0);
});

/** A new or changed scheduled task stays on the calling thread, in its project. */
const scheduleRefusal = Effect.fn("collaboratorGate.scheduleRefusal")(function* (
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  services: CollaboratorGateServices,
) {
  if (args.bindToCurrentThread === false) return COLLABORATOR_THREAD_REFUSAL;
  if (args.projectId === undefined) return undefined;
  const caller = scope.thread?.threadId;
  if (caller === undefined || Option.isNone(services.projections)) {
    return COLLABORATOR_THREAD_REFUSAL;
  }
  const projectId = yield* services.projections.value.getThreadRecords(caller, []).pipe(
    Effect.map(({ thread }) => thread.projectId as string),
    Effect.orElseSucceed(() => undefined),
  );
  return typeof args.projectId === "string" && args.projectId.trim() === projectId
    ? undefined
    : COLLABORATOR_THREAD_REFUSAL;
});

/**
 * Runs `handle` for another account's run only on threads it may reach, and cuts thread lists in
 * the answer to those it may read. The owner's own runs never come here.
 */
export const collaboratorCall = Effect.fn("collaboratorGate.call")(function* <A, E, R>(
  name: string,
  payload: unknown,
  scope: McpInvocationContext.McpInvocationScope,
  services: CollaboratorGateServices,
  handle: (payload: unknown) => Effect.Effect<A, E, R>,
) {
  if (isRefusedTool(name)) return refusal(COLLABORATOR_TOOL_REFUSAL);
  const reachAmong = makeReach(scope, services);
  const args = record(payload) ?? {};
  const named = threadIdsIn(payload);
  const allowedReach = READ_TOOLS.has(name) ? readable : drivable;
  if (name === "schedule_task") {
    const refused = yield* scheduleRefusal(args, scope, services);
    if (refused !== undefined) return refusal(refused);
  }
  const taskArgument = SCHEDULED_TASK_ARGUMENT[name];
  const taskId = taskArgument === undefined ? [] : trimmed(args[taskArgument]);
  if (taskId.length > 0) {
    if (Option.isNone(services.scheduledTasks)) return refusal(COLLABORATOR_THREAD_REFUSAL);
    const listed = yield* services.scheduledTasks.value.list().pipe(Effect.option);
    const task = Option.getOrUndefined(listed)?.tasks.find((item) => item.id === taskId[0]);
    if (task === undefined || task.threadId === null) return refusal(COLLABORATOR_THREAD_REFUSAL);
    const reach = yield* reachAmong([task.threadId]);
    if (!drivable(reach(task.threadId))) return refusal(COLLABORATOR_THREAD_REFUSAL);
  }
  if (named.length > 0) {
    const reach = yield* reachAmong(named);
    if (!named.every((id) => allowedReach(reach(id)))) {
      return refusal(COLLABORATOR_THREAD_REFUSAL);
    }
  }
  const result = yield* handle(payload);
  const structured = record(result)?.structuredContent;
  if (record(result)?.isError === true || structured === undefined) return result;
  return success(yield* filterResult(structured, reachAmong));
});
