// fwai: a run another account started here holds the collaborator role (every call, threaded or
// not), drives only its own thread and the subagents it delegated, reads those and threads shared
// with that account, and never reaches group chat content. Thread ids in arguments are checked
// before the tool runs; lists in results are cut.
import { activeThreadShares, RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import { narrowerRuntimeMode } from "../../orchestration-v2/fwai/fwaiRuntimePolicy.ts";
import { given } from "./argumentValues.ts";
import { isGroupChatCaller } from "./chatBotCaller.ts";
import { collaboratorMayCall } from "./permissions/collaboratorRole.ts";
import type { ToolCondition } from "./permissions/toolPermissions.ts";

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

const isRuntimeMode = Schema.is(RuntimeMode);

/** Tools that only read the threads they name; a shared thread is enough for these. */
const READ_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_wait",
]);

/** Argument keys that name a thread. */
const THREAD_KEY = /threadIds?$/i;
/** A review thread on the forge (`pull_request_respond`), not a thread here. */
const FORGE_THREAD_KEY = "reviewThreadId";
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
export function threadIdsIn(value: unknown, depth = 0): ReadonlyArray<string> {
  if (depth > MAX_NESTING) return [];
  if (Array.isArray(value)) return value.flatMap((item) => threadIdsIn(item, depth + 1));
  const fields = record(value);
  if (fields === undefined) return [];
  return Object.entries(fields).flatMap(([key, item]) => {
    if (key === FORGE_THREAD_KEY) return [];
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

/** Drops list entries, at any depth, that `keep` turns down by the threads they are about. */
export const withoutEntries = (
  value: unknown,
  keep: (subjects: ReadonlyArray<string | null>) => boolean,
  depth = 0,
): unknown => {
  if (depth > MAX_NESTING) return value;
  if (Array.isArray(value)) {
    return value
      .filter((entry) => keep(subjectsOf(entry) ?? []))
      .map((entry) => withoutEntries(entry, keep, depth + 1));
  }
  const fields = record(value);
  if (fields === undefined) return value;
  return Object.fromEntries(
    Object.entries(fields).map(([key, entry]) => [key, withoutEntries(entry, keep, depth + 1)]),
  );
};

export const toolSuccess = (structuredContent: unknown) =>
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
  return withoutEntries(value, (subjects) =>
    subjects.every((id) => id !== null && readable(reach(id))),
  );
});

/** A new or changed scheduled task stays on the calling thread, in its project. */
const scheduleRefusal = Effect.fn("collaboratorGate.scheduleRefusal")(function* (
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  services: CollaboratorGateServices,
) {
  if (args.bindToCurrentThread === false) return COLLABORATOR_THREAD_REFUSAL;
  if (!given(args.projectId)) return undefined;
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
 * What the role check needs that only the thread knows: whether `t3_thread_configure` raises the
 * target's run mode above the thread's current one or the run's own ceiling. A collaborator may
 * only tighten it; an unreadable or deleted thread, or a mode that is not one, counts as raising.
 * The caller checks the target is within reach first, so no other thread's mode is read.
 */
export const threadConfigureFacts = Effect.fn("collaboratorGate.callFacts")(function* (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  services: CollaboratorGateServices,
) {
  const facts = new Set<ToolCondition>();
  if (name !== "t3_thread_configure" || !given(args.runtimeMode)) return facts;
  const target = trimmed(args.threadId)[0] ?? scope.thread?.threadId;
  const current =
    target === undefined || Option.isNone(services.projections)
      ? undefined
      : yield* services.projections.value.getThreadRecords(ThreadId.make(target), []).pipe(
          Effect.map(({ thread }) => (thread.deletedAt === null ? thread.runtimeMode : undefined)),
          Effect.orElseSucceed(() => undefined),
        );
  const requested = args.runtimeMode;
  const ceiling = scope.fwaiRun?.runtimeModeCeiling;
  if (
    !isRuntimeMode(current) ||
    !isRuntimeMode(requested) ||
    narrowerRuntimeMode(requested, narrowerRuntimeMode(current, ceiling)) !== requested
  ) {
    facts.add("thread.runtimeModeWidens");
  }
  return facts;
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
  const args = record(payload) ?? {};
  const reachAmong = makeReach(scope, services);
  const named = threadIdsIn(payload);
  const allowedReach = READ_TOOLS.has(name) ? readable : drivable;
  // Reach first, so the role's facts never read a thread out of reach.
  if (named.length > 0) {
    const reach = yield* reachAmong(named);
    if (!named.every((id) => allowedReach(reach(id)))) {
      return refusal(COLLABORATOR_THREAD_REFUSAL);
    }
  }
  if (!collaboratorMayCall(name, args, yield* threadConfigureFacts(name, args, scope, services))) {
    return refusal(COLLABORATOR_TOOL_REFUSAL);
  }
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
  const result = yield* handle(payload);
  const structured = record(result)?.structuredContent;
  if (record(result)?.isError === true || structured === undefined) return result;
  return toolSuccess(yield* filterResult(structured, reachAmong));
});
