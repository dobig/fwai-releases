// fwai: the threads a group chat request's work reached (its runs carry the delivery wherever it
// started them, `callerRunIdentity`) and those it owns: what it created or forked (the thread's
// `originBotDeliveryId`) and its side chat (its own run is there), never a thread it only reached.
import {
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

/** What the walk reads of one thread; a thread that cannot be read has no thread and nothing. */
export interface DeliveryThreadRecords {
  readonly thread: { readonly originBotDeliveryId?: string | undefined } | undefined;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
}

export type ReadDeliveryThread = (threadId: ThreadId) => Effect.Effect<DeliveryThreadRecords>;

/** Threads with a run of `deliveryId`; none when they cannot be read. */
const threadsWithDeliveryRuns = (
  sql: Option.Option<SqlClient.SqlClient>,
  deliveryId: string,
): Effect.Effect<ReadonlyArray<ThreadId>> =>
  Option.isNone(sql)
    ? Effect.succeed([])
    : sql.value<{ readonly thread_id: string }>`
        SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
        WHERE json_valid(payload_json)
          AND json_extract(payload_json, '$.originBotDeliveryId') = ${deliveryId}
      `.pipe(
        Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
        Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
      );

const carriesDelivery = (records: DeliveryThreadRecords, deliveryId: string) =>
  records.thread?.originBotDeliveryId === deliveryId ||
  records.runs.some((run) => run.originBotDeliveryId === deliveryId);

/**
 * The request's whole subtree from `roots`, each thread read once: the threads its runs are in,
 * and every delegated task under any of them that carries it, however deep. Roots come first.
 */
export const deliverySubtree = Effect.fn("chatBot.deliverySubtree")(function* (
  roots: ReadonlyArray<ThreadId>,
  deliveryId: string,
  read: ReadDeliveryThread,
  sql: Option.Option<SqlClient.SqlClient>,
) {
  const tree = new Map<ThreadId, DeliveryThreadRecords>();
  const queue: Array<ThreadId> = [...roots, ...(yield* threadsWithDeliveryRuns(sql, deliveryId))];
  const candidates = new Map<ThreadId, DeliveryThreadRecords>();
  while (queue.length > 0) {
    const threadId = queue.shift()!;
    if (tree.has(threadId)) continue;
    const records = candidates.get(threadId) ?? (yield* read(threadId));
    tree.set(threadId, records);
    for (const task of records.subagents) {
      const child = task.childThreadId;
      if (child === null || tree.has(child) || candidates.has(child)) continue;
      const childRecords = yield* read(child);
      if (!carriesDelivery(childRecords, deliveryId)) continue;
      candidates.set(child, childRecords);
      queue.push(child);
    }
  }
  return tree as ReadonlyMap<ThreadId, DeliveryThreadRecords>;
});

/**
 * Whether the request owns a thread: its work created or forked it, or it is its side chat (its
 * own run is there). A thread of the owner's it only sent to, or a run it left there, is not.
 */
export const cameOfDelivery = (
  records: Pick<DeliveryThreadRecords, "thread" | "runs">,
  deliveryId: string,
) =>
  records.thread?.originBotDeliveryId === deliveryId ||
  records.runs.some((run) => run.botDeliveryId === deliveryId);

/** Whether a run is the request's: its own, or one its work started. */
export const isDeliveryRun = (run: OrchestrationV2Run, deliveryId: string) =>
  run.botDeliveryId === deliveryId || run.originBotDeliveryId === deliveryId;

/**
 * Whether `task` (read in its parent's records) is a delegated task the request itself started:
 * no link or assignee, delegated by one of its runs, into a child thread its work created.
 */
export const isOwnDelegatedTask = (
  task: OrchestrationV2Subagent,
  parent: Pick<DeliveryThreadRecords, "runs">,
  child: Pick<DeliveryThreadRecords, "thread">,
  deliveryId: string,
) => {
  if (task.link !== undefined || task.assignee !== undefined) return false;
  const delegating = parent.runs.find((run) => run.id === task.runId);
  return (
    delegating !== undefined &&
    isDeliveryRun(delegating, deliveryId) &&
    child.thread?.originBotDeliveryId === deliveryId
  );
};

/**
 * Whether the request's work may merge into `threadId`: a thread it owns, never the bot's bound
 * thread.
 */
export const mayMergeInto = Effect.fn("chatBot.mayMergeInto")(function* <E>(
  threadId: string,
  deliveryId: string,
  boundThreadId: string | undefined,
  read: (threadId: ThreadId) => Effect.Effect<Pick<DeliveryThreadRecords, "thread" | "runs">, E>,
) {
  if (boundThreadId !== undefined && threadId === boundThreadId) return false;
  return cameOfDelivery(yield* read(ThreadId.make(threadId)), deliveryId);
});
