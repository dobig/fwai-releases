// fwai: when the personal agent's window last replied. A shell names only its latest run, and in
// this window the next run is often queued or going by the time one ends: a client would never hear
// of the reply before it. Its figure tells an unread reply by this instead.
import type { OrchestrationV2Run, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";

type ReplyFields = Pick<OrchestrationV2ThreadShell, "fwaiAgentReplyAt">;

export interface AgentReplyRow {
  readonly fwai_agent_reply_at: string | null;
}

/**
 * The end of the window's newest run that replied; NULL for every other thread `t`, kept out of the
 * subquery. Unlike the loaded thread, it counts a scheduled run whose only `send_to_user` or
 * `html_render` failed, so a snapshot may light for that run until the window's next update.
 */
export const agentReplyAtSql = (
  sql: SqlClient.SqlClient,
  isSilentRun: (alias: string) => Statement.Fragment,
  quietRunTools: (alias: string) => Statement.Fragment,
) => sql`CASE WHEN t.thread_id GLOB 'personal-agent-????????-????-????-????-????????????' THEN (
  SELECT reply.completed_at
  FROM orchestration_v2_projection_runs reply
    INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
  WHERE reply.thread_id = t.thread_id
    AND reply.status IN ('completed', 'failed')
    AND NOT ${isSilentRun("reply")}
    AND coalesce(${quietRunTools("reply")}, 'replied') <> '[]'
  ORDER BY reply.ordinal DESC
  LIMIT 1
) END`;

export const agentReplyRowFields = (threadId: ThreadId, row: AgentReplyRow): ReplyFields =>
  isAgentWindowThreadId(threadId)
    ? {
        fwaiAgentReplyAt:
          row.fwai_agent_reply_at === null ? null : DateTime.makeUnsafe(row.fwai_agent_reply_at),
      }
    : {};

/** The same from a loaded thread, whose `runs` are the ones a shell shows. */
export const agentReplyFields = (
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  isQuiet: (run: OrchestrationV2Run) => boolean,
): ReplyFields =>
  isAgentWindowThreadId(threadId)
    ? {
        fwaiAgentReplyAt:
          runs
            .filter(
              (run) => (run.status === "completed" || run.status === "failed") && !isQuiet(run),
            )
            .toSorted((left, right) => right.ordinal - left.ordinal)[0]?.completedAt ?? null,
      }
    : {};
