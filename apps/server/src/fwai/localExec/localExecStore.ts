// fwai: `run_on_local` cards and their full logs, in fwai's own tables.
import { FwaiLocalExecCard, type FwaiLocalExecutionId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const CardJson = Schema.fromJsonString(FwaiLocalExecCard);
const decodeCard = Schema.decodeUnknownOption(CardJson);
const encodeCard = Schema.encodeSync(CardJson);

/** Cards a thread lists, newest last; older ones stay readable by id. */
const MAX_LISTED_CARDS = 200;

const decodeRows = (rows: ReadonlyArray<{ readonly card_json: string }>) =>
  rows.flatMap((row) => Option.toArray(decodeCard(row.card_json)));

export const saveCard = (sql: SqlClient.SqlClient, card: FwaiLocalExecCard) =>
  sql`
    INSERT INTO fwai_local_executions
      (execution_id, thread_id, run_id, status, created_at, card_json)
    VALUES (${card.executionId}, ${card.threadId}, ${card.runId}, ${card.status},
      ${card.createdAt}, ${encodeCard(card)})
    ON CONFLICT (execution_id) DO UPDATE SET
      status = excluded.status,
      card_json = excluded.card_json
  `.pipe(Effect.asVoid);

export const getCard = (sql: SqlClient.SqlClient, executionId: FwaiLocalExecutionId) =>
  sql<{ readonly card_json: string }>`
    SELECT card_json FROM fwai_local_executions WHERE execution_id = ${executionId}
  `.pipe(Effect.map((rows) => decodeRows(rows)[0]));

export const threadCards = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly card_json: string }>`
    SELECT card_json FROM (
      SELECT card_json, created_at, execution_id FROM fwai_local_executions
      WHERE thread_id = ${threadId}
      ORDER BY created_at DESC, execution_id DESC
      LIMIT ${MAX_LISTED_CARDS}
    ) ORDER BY created_at, execution_id
  `.pipe(Effect.map(decodeRows));

export const cardsWithStatus = (
  sql: SqlClient.SqlClient,
  statuses: ReadonlyArray<FwaiLocalExecCard["status"]>,
) =>
  sql<{ readonly card_json: string }>`
    SELECT card_json FROM fwai_local_executions
    WHERE status IN ${sql.in(statuses)}
    ORDER BY created_at, execution_id
  `.pipe(Effect.map(decodeRows));

/** The thread an execution belongs to, for the collaborator check of calls that name only it. */
export const executionThreadId = (sql: SqlClient.SqlClient, executionId: string) =>
  sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM fwai_local_executions WHERE execution_id = ${executionId}
  `.pipe(Effect.map((rows) => (rows[0]?.thread_id as ThreadId | undefined) ?? null));

const encoder = new TextEncoder();

/** `data` is whole characters; `offset` counts the UTF-8 bytes before it. */
export const appendLog = (
  sql: SqlClient.SqlClient,
  executionId: FwaiLocalExecutionId,
  offset: number,
  data: string,
) =>
  sql`
    INSERT INTO fwai_local_execution_logs (execution_id, byte_offset, byte_length, data)
    VALUES (${executionId}, ${offset}, ${encoder.encode(data).length}, ${data})
  `.pipe(Effect.asVoid);

/** Bytes `[offset, offset + limit)` of the log, or fewer where it ends. */
export const readLogBytes = Effect.fn("localExecStore.readLogBytes")(function* (
  sql: SqlClient.SqlClient,
  executionId: FwaiLocalExecutionId,
  offset: number,
  limit: number,
) {
  const end = offset + limit;
  const rows = yield* sql<{ readonly byte_offset: number; readonly data: string }>`
    SELECT byte_offset, data FROM fwai_local_execution_logs
    WHERE execution_id = ${executionId}
      AND byte_offset < ${end}
      AND byte_offset + byte_length > ${offset}
    ORDER BY byte_offset
  `;
  const out = new Uint8Array(limit);
  let length = 0;
  for (const row of rows) {
    const data = encoder.encode(row.data);
    const from = Math.max(0, offset - row.byte_offset);
    const to = Math.min(data.length, end - row.byte_offset);
    const at = row.byte_offset + from - offset;
    if (at !== length) break;
    out.set(data.subarray(from, to), at);
    length = at + (to - from);
  }
  return out.subarray(0, length);
});

/** The longest prefix of `bytes` that ends on a UTF-8 character boundary. */
export const utf8Prefix = (bytes: Uint8Array) => {
  let back = 0;
  while (
    back < 3 &&
    bytes.length - back - 1 >= 0 &&
    (bytes[bytes.length - back - 1]! & 0xc0) === 0x80
  ) {
    back++;
  }
  const lead = bytes.length - back - 1;
  if (lead < 0) return bytes;
  const byte = bytes[lead]!;
  const needs = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return needs > back + 1 ? bytes.subarray(0, lead) : bytes;
};
