import {
  AUTOMATION_SETTLED_KEPT,
  type FwaiOlderSettledAutomations,
  isListedThreadLineage,
  isOlderSettledAutomationShell,
  type ProjectId,
  ScheduledTaskId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { ActiveShellIndexEntry } from "../ProjectionStore.ts";
import type { loadSubscriberShellSnapshot } from "../ShellStream.ts";

// fwai: threads a scheduled task's run opened are their own lane (the client's "Automations"
// folder), never older settled threads. A snapshot that omits older settled threads keeps the lane's
// newest and names its cut in `fwaiOlderSettledAutomations`, as `olderSettled` does for Settled;
// clients page the rest with `getOlderSettledThreads` and `fwaiAutomations`.

const NONE: ReadonlyMap<string, ScheduledTaskId> = new Map();

/** Unarchived threads a scheduled task's run opened, with the task; empty without a database. */
const automationTaskIds: Effect.Effect<ReadonlyMap<string, ScheduledTaskId>> = Effect.serviceOption(
  SqlClient.SqlClient,
).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed(NONE),
      onSome: (sql) =>
        sql<{ readonly thread_id: string; readonly task_id: string }>`
            SELECT thread_id, json_extract(payload_json, '$.fwaiScheduledTaskId') AS task_id
            FROM orchestration_v2_projection_threads
            WHERE archived_at IS NULL
              AND deleted_at IS NULL
              AND json_valid(payload_json)
              AND json_type(payload_json, '$.fwaiScheduledTaskId') = 'text'
          `.pipe(
          Effect.map((rows) =>
            rows.length === 0
              ? NONE
              : new Map(rows.map((row) => [row.thread_id, ScheduledTaskId.make(row.task_id)])),
          ),
          Effect.orElseSucceed(() => NONE),
        ),
    }),
  ),
);

type LaneEntry = ActiveShellIndexEntry & { readonly fwaiScheduledTaskId?: ScheduledTaskId };

/** Where a snapshot cut the lane, and how many of its threads are older per project. */
export interface AutomationLaneCut {
  readonly beforeMs: number;
  readonly counts: ReadonlyArray<{ readonly projectId: ProjectId; readonly count: number }>;
}

/**
 * The threads above every child a snapshot keeps: side chats, and subagents that are live, the
 * parent of a linked environment's task, or all of them when idle ones are kept, with the parent and
 * root of each subagent that has children. `ShellStream` keeps the same threads in Settled's lane.
 */
function keptChildAncestorIds(
  index: ReadonlyArray<ActiveShellIndexEntry>,
  omitIdleSubagents: boolean,
): ReadonlySet<string> {
  const subagentParentIds = new Set<string>();
  for (const entry of index) {
    if (entry.lineage.relationshipToParent === "subagent" && entry.lineage.parentThreadId) {
      subagentParentIds.add(entry.lineage.parentThreadId);
    }
  }
  const ids = new Set<string>();
  for (const entry of index) {
    const subagent = entry.lineage.relationshipToParent === "subagent";
    const kept =
      entry.lineage.sideChat === true ||
      (subagent &&
        (!omitIdleSubagents ||
          entry.mayBeLive ||
          entry.hasRemoteTasks ||
          subagentParentIds.has(entry.id)));
    if (!kept) continue;
    if (entry.lineage.parentThreadId) ids.add(entry.lineage.parentThreadId);
    ids.add(entry.lineage.rootThreadId);
  }
  return ids;
}

/**
 * Index entries with their lane, and without the automation threads a snapshot leaves out: those
 * settled before the newest `AUTOMATION_SETTLED_KEPT` (ties stay) that are not pinned, snoozed,
 * possibly live, or above a child the snapshot keeps. Only snapshots that omit older settled
 * threads leave them out, and only those get a cut.
 */
export function automationLaneEntries(
  index: ReadonlyArray<ActiveShellIndexEntry>,
  taskIds: ReadonlyMap<string, ScheduledTaskId>,
  options: {
    readonly omitOlderSettled?: boolean | undefined;
    readonly omitIdleSubagents?: boolean | undefined;
  },
): { readonly entries: ReadonlyArray<LaneEntry>; readonly cut: AutomationLaneCut | undefined } {
  const entries: ReadonlyArray<LaneEntry> =
    taskIds.size === 0
      ? index
      : index.map((entry) => {
          const taskId = taskIds.get(entry.id);
          return taskId === undefined ? entry : { ...entry, fwaiScheduledTaskId: taskId };
        });
  if (options.omitOlderSettled !== true) return { entries, cut: undefined };
  const settledTimes = entries
    .filter(
      (entry) =>
        entry.fwaiScheduledTaskId !== undefined &&
        isListedThreadLineage(entry.lineage) &&
        entry.settledOverride === "settled" &&
        entry.settledAt !== null,
    )
    .map((entry) => DateTime.toEpochMillis(entry.settledAt!))
    .sort((left, right) => right - left);
  // With fewer than the kept number, the oldest one is the cut, so none is older. A lane with no
  // settled thread has nothing to page and names no cut.
  const beforeMs = settledTimes[AUTOMATION_SETTLED_KEPT - 1] ?? settledTimes.at(-1);
  if (beforeMs === undefined) return { entries, cut: undefined };
  const counts = new Map<ProjectId, number>();
  const ancestorIds = keptChildAncestorIds(entries, options.omitIdleSubagents === true);
  const kept = entries.filter((entry) => {
    if (!isOlderSettledAutomationShell(entry, beforeMs)) return true;
    counts.set(entry.projectId, (counts.get(entry.projectId) ?? 0) + 1);
    return (
      entry.pinnedAt != null ||
      entry.snoozedUntil != null ||
      entry.mayBeLive ||
      entry.hasRemoteTasks ||
      ancestorIds.has(entry.id)
    );
  });
  return {
    entries: kept,
    cut: { beforeMs, counts: Array.from(counts, ([projectId, count]) => ({ projectId, count })) },
  };
}

/** The snapshot field naming a lane cut. */
export function olderSettledAutomations(
  cut: AutomationLaneCut,
  snapshotSequence: number,
): FwaiOlderSettledAutomations {
  return {
    before: DateTime.formatIso(DateTime.makeUnsafe(cut.beforeMs)),
    asOfSequence: snapshotSequence,
    counts: cut.counts,
  };
}

/**
 * `loadSubscriberShellSnapshot` with the Automations lane: the store's index carries each
 * thread's lane, the lane's older threads are never read, and a snapshot that omits older settled
 * threads names the lane's cut in `fwaiOlderSettledAutomations`.
 */
export const withAutomationLane =
  (load: typeof loadSubscriberShellSnapshot) =>
  <E1, E2, E3, E4, E5>(input: Parameters<typeof load<E1, E2, E3, E4, E5>>[0]) =>
    Effect.gen(function* () {
      let cut: AutomationLaneCut | undefined;
      const result = yield* load({
        ...input,
        listShellIndex: Effect.zipWith(
          input.listShellIndex,
          automationTaskIds,
          (index, taskIds) => {
            const lane = automationLaneEntries(index, taskIds, input.options);
            cut = lane.cut;
            return lane.entries;
          },
        ),
      });
      if (cut === undefined) return result;
      const fwaiOlderSettledAutomations = olderSettledAutomations(
        cut,
        result.snapshot.snapshotSequence,
      );
      return { ...result, snapshot: { ...result.snapshot, fwaiOlderSettledAutomations } };
    }).pipe(Effect.withSpan("AutomationThreads.withAutomationLane"));

/** A snapshot without the lane's cut, for a collaborator, who never pages it. */
export const withoutLaneCut = <S extends { readonly fwaiOlderSettledAutomations?: unknown }>({
  fwaiOlderSettledAutomations: _cut,
  ...snapshot
}: S) => snapshot;

/** Search's lane cut: an automation thread is older below the lane's own cut, when sent. */
export const FwaiLaneCutRequest = {
  automationsBefore: Schema.NullOr(Schema.String),
} as const;

export const laneCut = (input: { readonly fwaiOlderAutomationsBefore?: string | undefined }) => ({
  automationsBefore: input.fwaiOlderAutomationsBefore ?? null,
});

export interface FwaiLaneCut {
  readonly automationsBefore?: string | null | undefined;
}

/** The later of both lanes' cuts: upstream's indexed `settledAt` bound, narrowed per lane below. */
export const outerCut = (before: string, cut: FwaiLaneCut) =>
  cut.automationsBefore != null && cut.automationsBefore > before ? cut.automationsBefore : before;

/**
 * `threads` settled before its lane's cut: Settled's `before`, or the lane's own. Without an
 * Automations cut upstream's indexed `settledAt < before` already says it, so this adds nothing.
 */
export const olderSettledSearchSql = (sql: SqlClient.SqlClient, before: string, cut: FwaiLaneCut) =>
  cut.automationsBefore == null
    ? sql`1`
    : sql`json_extract(threads.payload_json, '$.settledAt') < (CASE
        WHEN json_type(threads.payload_json, '$.fwaiScheduledTaskId') = 'text'
        THEN ${cut.automationsBefore} ELSE ${before} END)`;

/**
 * `listOlderSettledThreads`' lane: Settled's pages and counts leave automation threads out, and an
 * `fwaiAutomations` read pages only them.
 */
export const automationLaneSql = (
  sql: SqlClient.SqlClient,
  query: { readonly fwaiAutomations?: boolean | undefined },
) =>
  query.fwaiAutomations === true
    ? sql`json_type(t.payload_json, '$.fwaiScheduledTaskId') = 'text'`
    : sql`json_type(t.payload_json, '$.fwaiScheduledTaskId') IS NOT 'text'`;
