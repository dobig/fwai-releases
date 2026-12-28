// fwai: `t3_thread_search` from the personal agent's window. Upstream's search leaves subagent
// threads out, and the window's work is its subagents, so its own tasks are searched here: titles
// in memory, and message text among the newest messages of the most recently updated ones.
import {
  IsoDateTime,
  OrchestrationThreadSearchSource,
  ProjectId,
  type OrchestrationSearchThreadsInput,
  ThreadId,
} from "@t3tools/contracts";
import { foldSearchQuery, messageMatcher, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  buildSearchSnippet,
  type ThreadSearch,
  ThreadSearchError,
  type ThreadSearchHit,
} from "../../orchestration-v2/ThreadSearch.ts";
import { isRequestThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import { isCurrentAgentWindow } from "./currentAgentWindow.ts";

/** Older tasks are found by title and by the window's WORK.md. */
const TASKS_SEARCHED_BY_TEXT = 200;
const MESSAGES_PER_TASK = 40;
const DEFAULT_LIMIT = 50;

type SearchInput = OrchestrationSearchThreadsInput & { readonly projectId?: ProjectId | undefined };
type Hit = ThreadSearchHit & { readonly ownTask?: true };

interface Found {
  readonly matches: ReadonlyArray<Hit>;
}

const FamilyRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(Schema.String),
});
const decodeFamily = Schema.decodeUnknownEffect(Schema.Array(FamilyRow));
const MessageRow = Schema.Struct({
  threadId: ThreadId,
  source: OrchestrationThreadSearchSource,
  text: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
const decodeMessages = Schema.decodeUnknownEffect(Schema.Array(MessageRow));

/** Every thread under the window's root; the expression is the root-thread index's own. */
export const familyQuery = (sql: SqlClient.SqlClient, windowId: string) => sql`
  SELECT
    thread_id AS "threadId",
    project_id AS "projectId",
    title,
    json_extract(payload_json, '$.lineage.parentThreadId') AS "parentThreadId",
    json_extract(payload_json, '$.lineage.relationshipToParent') AS "relationshipToParent",
    updated_at AS "updatedAt",
    deleted_at AS "deletedAt"
  FROM orchestration_v2_projection_threads
  WHERE (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END) = (
    SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END
    FROM orchestration_v2_projection_threads WHERE thread_id = ${windowId}
  )
`;

/** Each thread's newest messages, reached through the thread's index before any text is read. */
export const newestMessagesQuery = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) =>
  sql`
  SELECT
    messages.thread_id AS "threadId",
    messages.role AS source,
    json_extract(messages.payload_json, '$.text') AS text,
    messages.created_at AS "createdAt"
  FROM json_each(${JSON.stringify(threadIds)}) AS tasks
  CROSS JOIN orchestration_v2_projection_messages AS messages
  WHERE messages.rowid IN (
    SELECT newest.rowid
    FROM orchestration_v2_projection_messages AS newest
      INDEXED BY orchestration_v2_projection_messages_thread_created_idx
    WHERE newest.thread_id = tasks.value
    ORDER BY newest.created_at DESC, newest.message_id DESC
    LIMIT ${MESSAGES_PER_TASK}
  )
    AND messages.role IN ('user', 'assistant')
  ORDER BY tasks.key, messages.created_at DESC
`;

const queryFailed = (cause: unknown) => new ThreadSearchError({ operation: "query", cause });
const decodeFailed = (cause: unknown) => new ThreadSearchError({ operation: "decode", cause });

/** The threads whose every hop up to the window is a delegated task. */
const tasksOf = (windowId: string, rows: ReadonlyArray<typeof FamilyRow.Type>) => {
  const byId = new Map<string, typeof FamilyRow.Type>(rows.map((row) => [row.threadId, row]));
  return rows.filter((row) => {
    if (row.deletedAt !== null || isRequestThreadId(row.threadId)) return false;
    const seen = new Set<string>();
    let current: typeof FamilyRow.Type | undefined = row;
    while (current !== undefined && !seen.has(current.threadId)) {
      seen.add(current.threadId);
      if (current.relationshipToParent !== "subagent" || current.parentThreadId === null) {
        return false;
      }
      if (current.parentThreadId === windowId) return true;
      current = byId.get(current.parentThreadId);
    }
    return false;
  });
};

const searchOwnTasks = Effect.fn("fwai.agentWindowSearch.ownTasks")(function* (
  sql: SqlClient.SqlClient,
  windowId: string,
  input: SearchInput,
) {
  const family = yield* familyQuery(sql, windowId).pipe(
    Effect.mapError(queryFailed),
    Effect.flatMap((rows) => decodeFamily(rows).pipe(Effect.mapError(decodeFailed))),
  );
  const tasks = tasksOf(windowId, family)
    .filter((task) => input.projectId === undefined || task.projectId === input.projectId)
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const query = foldSearchQuery(input.query);
  const titled = tasks
    .flatMap((task) => {
      const match = scoreThreadSearch(
        query,
        { title: task.title, activityAt: Date.parse(task.updatedAt) },
        now,
        { picks: false },
      );
      return match === null ? [] : [{ task, match }];
    })
    .toSorted(
      (left, right) =>
        right.match.quality - left.match.quality || right.match.score - left.match.score,
    )
    .map(({ task }): Hit => ({
      threadId: task.threadId,
      projectId: task.projectId,
      title: task.title,
      source: "title",
      ownTask: true,
    }));
  const shown = new Set(titled.map((hit) => hit.threadId));
  const byId = new Map(
    tasks
      .filter((task) => !shown.has(task.threadId))
      .slice(0, TASKS_SEARCHED_BY_TEXT)
      .map((task) => [task.threadId, task]),
  );
  if (byId.size === 0) return titled;
  const messages = yield* newestMessagesQuery(sql, [...byId.keys()]).pipe(
    Effect.mapError(queryFailed),
    Effect.flatMap((rows) => decodeMessages(rows).pipe(Effect.mapError(decodeFailed))),
  );
  const matchText = messageMatcher(input.query);
  const best = new Map<string, { readonly quality: number; readonly hit: Hit }>();
  for (const message of messages) {
    const task = byId.get(message.threadId);
    const match = task === undefined || message.text === null ? null : matchText(message.text);
    if (task === undefined || match === null) continue;
    // Newest first, so an equal match keeps the later message.
    if ((best.get(task.threadId)?.quality ?? 0) >= match.quality) continue;
    best.set(task.threadId, {
      quality: match.quality,
      hit: {
        threadId: task.threadId,
        projectId: task.projectId,
        title: task.title,
        source: message.source,
        snippet: buildSearchSnippet(message.text ?? "", match.offset),
        messageCreatedAt: message.createdAt,
        ownTask: true,
      },
    });
  }
  return [
    ...titled,
    ...[...best.values()]
      .toSorted((left, right) => right.quality - left.quality)
      .map(({ hit }) => hit),
  ];
});

/**
 * The window searches every project unless it names one, and finds its own tasks first; every other
 * caller gets `search` as it was, in `projectId` or its own project.
 */
export const searchThreads = Effect.fn("fwai.agentWindowSearch.searchThreads")(function* (
  search: Pick<ThreadSearch["Service"], "searchThreads">,
  caller: { readonly id: string; readonly projectId: ProjectId } | undefined,
  input: SearchInput,
) {
  if (caller === undefined || !(yield* isCurrentAgentWindow(caller.id))) {
    const found: Found = yield* search.searchThreads({
      ...input,
      projectId: input.projectId ?? caller?.projectId,
    });
    return found;
  }
  const limit = input.limit ?? DEFAULT_LIMIT;
  const { matches } = yield* search.searchThreads(input);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const own = Option.isNone(sql) ? [] : yield* searchOwnTasks(sql.value, caller.id, input);
  const others = matches.filter(({ threadId }) => !isRequestThreadId(threadId));
  // Own tasks lead, and leave at least half the rows to the rest when both are many.
  const kept = own.slice(0, Math.max(Math.ceil(limit / 2), limit - others.length));
  const found: Found = { matches: [...kept, ...others.slice(0, limit - kept.length)] };
  return found;
});
