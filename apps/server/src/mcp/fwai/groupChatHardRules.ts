// fwai: what a group chat request's work may never do, the bot owner's approval included.
// groupChatGate checks these before it asks the owner anything.
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import { mayMergeInto } from "../../chatBot/chatBotDeliveryThreads.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";

export const BOUND_THREAD_REFUSAL =
  "A run started from a group chat cannot archive, unarchive or delete its bot's own thread, nor the project it is in.";

export const MERGE_BACK_REFUSAL =
  "A run started from a group chat can merge only into a thread this request's own work opened, never into its bot's thread.";

export const DELIVERY_ENDED_REFUSAL =
  "The group chat request this run works for has ended or is not held here; it can do nothing more.";

const BOUND_THREAD_ACTIONS: ReadonlySet<unknown> = new Set(["archive", "unarchive", "delete"]);

type Projections = Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;

/** Compared as the tool's schema will decode it: ids trim. */
const trimmed = (value: unknown) => (typeof value === "string" ? value.trim() : value);

/** A thread and its runs; fails when they cannot be read, so every rule reading it fails closed. */
const recordsOf = (projections: Projections) => (threadId: ThreadId) =>
  Option.isNone(projections)
    ? Effect.fail("unreadable" as const)
    : projections.value.getThreadRecords(threadId, ["runs"]).pipe(
        Effect.map(({ thread, runs }) => ({ thread, runs })),
        Effect.mapError(() => "unreadable" as const),
      );

/** The bound thread's project; undefined when it cannot be read. */
const boundProject = (projections: Projections, boundThreadId: string) =>
  Option.isNone(projections)
    ? Effect.undefined
    : projections.value.getThreadShell(ThreadId.make(boundThreadId)).pipe(
        Effect.map((shell) => shell?.projectId),
        Effect.orElseSucceed(() => undefined),
      );

/**
 * Why a group chat caller's call is refused outright, if it is. `row` is its delivery; without one
 * nothing tells the bound thread apart, so what could touch it is refused.
 */
export const hardRuleRefusal = Effect.fn("groupChatHardRules.refusal")(function* (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  row: Pick<ChatBotStore.StoredDelivery, "deliveryId" | "threadId"> | undefined,
  projections: Projections,
) {
  if (name === "t3_thread_organize" && BOUND_THREAD_ACTIONS.has(args.action)) {
    const named = trimmed(args.threadId);
    const target = typeof named === "string" && named !== "" ? named : scope.thread?.threadId;
    if (row === undefined || target === row.threadId) return BOUND_THREAD_REFUSAL;
  }
  if (name === "t3_project_delete") {
    if (row === undefined) return BOUND_THREAD_REFUSAL;
    const project = yield* boundProject(projections, row.threadId);
    if (project === undefined || project === trimmed(args.projectId)) return BOUND_THREAD_REFUSAL;
  }
  if (name === "t3_thread_transfer" && args.action === "merge_back") {
    const target = trimmed(args.targetThreadId);
    // Upstream's handler asks for a missing target.
    if (target === undefined) return undefined;
    if (
      row === undefined ||
      typeof target !== "string" ||
      !(yield* mayMergeInto(target, row.deliveryId, row.threadId, recordsOf(projections)).pipe(
        Effect.orElseSucceed(() => false),
      ))
    ) {
      return MERGE_BACK_REFUSAL;
    }
  }
  return undefined;
});

/**
 * Whether the request runs in its bot's own thread, as one that could not open its side chat did
 * before dobig/fwai_code#706 (it fails now): the delivery's own run is there. Fails when the bound
 * thread's runs cannot be read.
 */
const runsInBoundThread = Effect.fn("groupChatHardRules.runsInBoundThread")(function* (
  row: Pick<ChatBotStore.StoredDelivery, "deliveryId" | "threadId">,
  projections: Projections,
) {
  const { runs } = yield* recordsOf(projections)(ThreadId.make(row.threadId));
  return runs.some((run) => run.botDeliveryId === row.deliveryId);
});

/**
 * Whether the request's work may ask the bot owner for a permission: never while it runs in the
 * bound thread, where an approval's continuation would have no side chat to run in, nor when that
 * cannot be told. The permission request tool and `permission_denied.requestable` must both read
 * this.
 */
export const mayRequestPermission = Effect.fn("groupChatHardRules.mayRequestPermission")(function* (
  row: Pick<ChatBotStore.StoredDelivery, "deliveryId" | "threadId"> | undefined,
  projections: Projections,
) {
  if (row === undefined) return false;
  return yield* runsInBoundThread(row, projections).pipe(
    Effect.map((inBound) => !inBound),
    Effect.orElseSucceed(() => false),
  );
});
