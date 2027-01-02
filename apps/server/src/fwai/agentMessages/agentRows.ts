import { AgentEnvironmentRecord, AgentRequest } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

// fwai: the rows of `fwai_agent_requests` (migration 028). A `handling` row is a request this
// computer is the record of; an `asked` row one it sent. Every read and write names the account,
// so a computer that switches accounts never mixes them.

export type AgentRowRole = "handling" | "asked";

/** A forward the owner decided on, sent as `agent.ask` and concluded by the relay's answer. */
export const PendingForward = Schema.Struct({
  id: Schema.String,
  toAccountId: Schema.String,
  text: Schema.String,
  commandId: Schema.NullOr(Schema.String),
  sent: Schema.Boolean,
});
export type PendingForward = typeof PendingForward.Type;

/** What is left to do outside the channel's transactions. */
export const AgentRowWork = Schema.Struct({
  /** Stop the request's running turns; `drop` then deletes the row. */
  stop: Schema.optionalKey(Schema.Boolean),
  /** The first reset count whose turns `stop` means, for a request that started over since. */
  stopFrom: Schema.optionalKey(Schema.Number),
  drop: Schema.optionalKey(Schema.Boolean),
  /** An asked request ended: wake its thread once. */
  wake: Schema.optionalKey(Schema.Boolean),
  /** An asked request the relay refused after `/ask` stopped waiting: say so in its thread. */
  refused: Schema.optionalKey(Schema.String),
});
export type AgentRowWork = typeof AgentRowWork.Type;

export interface AgentRow {
  readonly accountId: string;
  readonly role: AgentRowRole;
  readonly requestId: string;
  readonly generation: number;
  readonly resetCount: number;
  /** Null for an asked request known only by id, from the relay's list. */
  readonly request: AgentRequest | null;
  readonly open: boolean;
  /** Its state is to be sent. */
  readonly dirty: boolean;
  /** The relay accepted the state as it is now. */
  readonly confirmed: boolean;
  /** The `decision.at` the relay accepted as approved and waiting to run: work may start. */
  readonly registeredAt: string | null;
  /**
   * The `decision.at` of an approval taken over from the old path on this computer: an older
   * version may have run it under the request's plain ids.
   */
  readonly oldPathApproval: string | null;
  readonly lastCommandId: string | null;
  readonly commandError: string | null;
  readonly forward: PendingForward | null;
  readonly work: AgentRowWork;
  readonly updatedAt: number;
  readonly closedAt: number | null;
}

const RequestJson = Schema.fromJsonString(AgentRequest);
const decodeRequest = Schema.decodeUnknownOption(RequestJson);
const encodeRequest = Schema.encodeSync(RequestJson);
const ForwardJson = Schema.fromJsonString(PendingForward);
const decodeForward = Schema.decodeUnknownOption(ForwardJson);
const encodeForward = Schema.encodeSync(ForwardJson);
const WorkJson = Schema.fromJsonString(AgentRowWork);
const decodeWork = Schema.decodeUnknownOption(WorkJson);
const encodeWork = Schema.encodeSync(WorkJson);
const AgentJson = Schema.fromJsonString(Schema.NullOr(AgentEnvironmentRecord));
const decodeAgent = Schema.decodeUnknownOption(AgentJson);
export const encodeAgent = Schema.encodeSync(AgentJson);

const num = (value: unknown) => (typeof value === "bigint" ? Number(value) : Number(value));
const str = (value: unknown) => (value === null || value === undefined ? null : String(value));

const fromSql = (row: Record<string, unknown>): AgentRow => {
  const requestJson = str(row.requestJson);
  const forwardJson = str(row.forwardJson);
  const workJson = str(row.workJson);
  return {
    accountId: String(row.accountId),
    role: row.role === "asked" ? "asked" : "handling",
    requestId: String(row.requestId),
    generation: num(row.generation),
    resetCount: num(row.resetCount),
    request: requestJson === null ? null : Option.getOrNull(decodeRequest(requestJson)),
    open: num(row.open) === 1,
    dirty: num(row.dirty) === 1,
    confirmed: num(row.confirmed) === 1,
    registeredAt: str(row.registeredAt),
    oldPathApproval: str(row.oldPathApproval),
    lastCommandId: str(row.lastCommandId),
    commandError: str(row.commandError),
    forward: forwardJson === null ? null : Option.getOrNull(decodeForward(forwardJson)),
    work: workJson === null ? {} : Option.getOrElse(decodeWork(workJson), () => ({})),
    updatedAt: num(row.updatedAt),
    closedAt: row.closedAt === null || row.closedAt === undefined ? null : num(row.closedAt),
  };
};

const COLUMNS = `account_id AS "accountId", role, request_id AS "requestId", generation,
  reset_count AS "resetCount", request_json AS "requestJson", open, dirty, confirmed,
  registered_at AS "registeredAt", old_path_approval AS "oldPathApproval", last_command_id AS "lastCommandId",
  command_error AS "commandError", forward_json AS "forwardJson", work_json AS "workJson",
  updated_at AS "updatedAt", closed_at AS "closedAt"`;

export const newRow = (input: {
  readonly accountId: string;
  readonly role: AgentRowRole;
  readonly requestId: string;
  readonly at: number;
}): AgentRow => ({
  accountId: input.accountId,
  role: input.role,
  requestId: input.requestId,
  generation: 0,
  resetCount: 0,
  request: null,
  open: true,
  dirty: false,
  confirmed: false,
  registeredAt: null,
  oldPathApproval: null,
  lastCommandId: null,
  commandError: null,
  forward: null,
  work: {},
  updatedAt: input.at,
  closedAt: null,
});

/** A request's `updatedAt` only moves forward, so its relay copy names one version of it. */
export const nextUpdatedAt = (previous: string, now: number): string => {
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
  if (nowIso > previous) return nowIso;
  const after = DateTime.toEpochMillis(DateTime.makeUnsafe(previous)) + 1;
  return DateTime.formatIso(DateTime.makeUnsafe(after));
};

export const makeAgentRows = (sql: SqlClient.SqlClient) => {
  const get = Effect.fn("AgentRows.get")(function* (
    accountId: string,
    role: AgentRowRole,
    requestId: string,
  ) {
    const rows = yield* sql<Record<string, unknown>>`
      SELECT ${sql.literal(COLUMNS)} FROM fwai_agent_requests
      WHERE account_id = ${accountId} AND role = ${role} AND request_id = ${requestId}`;
    return rows[0] === undefined ? null : fromSql(rows[0]);
  });

  const list = Effect.fn("AgentRows.list")(function* (
    accountId: string,
    role: AgentRowRole,
    filter: "open" | "all" | "attention",
  ) {
    const where =
      filter === "open"
        ? sql`AND open = 1`
        : filter === "attention"
          ? sql`AND (open = 1 OR dirty = 1 OR work_json IS NOT NULL)`
          : sql``;
    const rows = yield* sql<Record<string, unknown>>`
      SELECT ${sql.literal(COLUMNS)} FROM fwai_agent_requests
      WHERE account_id = ${accountId} AND role = ${role} ${where}
      ORDER BY request_id`;
    return rows.map(fromSql);
  });

  const put = Effect.fn("AgentRows.put")(function* (row: AgentRow) {
    const work = Object.keys(row.work).length === 0 ? null : encodeWork(row.work);
    yield* sql`INSERT INTO fwai_agent_requests (account_id, role, request_id, generation,
        reset_count, request_json, open, dirty, confirmed, registered_at, old_path_approval,
        last_command_id, command_error, forward_json, work_json, updated_at, closed_at)
      VALUES (${row.accountId}, ${row.role}, ${row.requestId}, ${row.generation},
        ${row.resetCount}, ${row.request === null ? null : encodeRequest(row.request)},
        ${row.open ? 1 : 0}, ${row.dirty ? 1 : 0}, ${row.confirmed ? 1 : 0}, ${row.registeredAt},
        ${row.oldPathApproval}, ${row.lastCommandId}, ${row.commandError},
        ${row.forward === null ? null : encodeForward(row.forward)}, ${work}, ${row.updatedAt},
        ${row.closedAt})
      ON CONFLICT (account_id, role, request_id) DO UPDATE SET
        generation = excluded.generation, reset_count = excluded.reset_count,
        request_json = excluded.request_json, open = excluded.open, dirty = excluded.dirty,
        confirmed = excluded.confirmed, registered_at = excluded.registered_at,
        old_path_approval = excluded.old_path_approval,
        last_command_id = excluded.last_command_id, command_error = excluded.command_error,
        forward_json = excluded.forward_json, work_json = excluded.work_json,
        updated_at = excluded.updated_at, closed_at = excluded.closed_at`;
  });

  const remove = Effect.fn("AgentRows.remove")(function* (row: AgentRow) {
    yield* sql`DELETE FROM fwai_agent_requests
      WHERE account_id = ${row.accountId} AND role = ${row.role} AND request_id = ${row.requestId}`;
  });

  /** Ended rows past `before`, gone: a handled one stays for the same colleague's later requests. */
  const prune = Effect.fn("AgentRows.prune")(function* (before: number) {
    yield* sql`DELETE FROM fwai_agent_requests
      WHERE open = 0 AND dirty = 0 AND work_json IS NULL AND closed_at IS NOT NULL
        AND closed_at < ${before}`;
  });

  const getValue = Effect.fn("AgentRows.getValue")(function* (accountId: string, name: string) {
    const rows = yield* sql<{ readonly value: string }>`
      SELECT value FROM fwai_agent_channel WHERE account_id = ${accountId} AND name = ${name}`;
    return rows[0]?.value ?? null;
  });

  const setValue = Effect.fn("AgentRows.setValue")(function* (
    accountId: string,
    name: string,
    value: string,
  ) {
    yield* sql`INSERT INTO fwai_agent_channel (account_id, name, value)
      VALUES (${accountId}, ${name}, ${value})
      ON CONFLICT (account_id, name) DO UPDATE SET value = excluded.value`;
  });

  const getAgent = Effect.fn("AgentRows.getAgent")(function* (accountId: string) {
    const value = yield* getValue(accountId, "agent");
    return value === null ? undefined : Option.getOrUndefined(decodeAgent(value));
  });

  return { get, list, put, remove, prune, getValue, setValue, getAgent };
};

export type AgentRows = ReturnType<typeof makeAgentRows>;
