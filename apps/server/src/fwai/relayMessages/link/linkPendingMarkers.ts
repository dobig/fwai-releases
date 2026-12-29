import { LinkThreadRef } from "@t3tools/contracts";
import { RelayLinkEnvelope } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

// fwai: the "no conclusion yet" marker of a task sent on the channel (rule N1), one row of the
// channel's own `fwai_message_channel` table per task, so no migration. Only a task with a marker
// has a deadline; it goes once an answer, refusal, status or result arrives, or the task moves to
// the old HTTP path.

const PREFIX = "link.pending:";

export const LinkPendingMarker = Schema.Struct({
  /** `bindingKey` of the binding the task was written under. */
  binding: Schema.String,
  createdAtMs: Schema.Number,
  /** The channel's id for the `link.task` message, which `relay.undelivered` names. */
  messageId: Schema.String,
  /** Where the task went: only that thread's answer, status or result concludes it. */
  target: LinkThreadRef,
  /** The task as the old path sends it, should it have to move there later. */
  envelope: RelayLinkEnvelope,
  /** Moving to the old path: no longer waiting on the channel, so no deadline. */
  legacy: Schema.optionalKey(Schema.Boolean),
});
export type LinkPendingMarker = typeof LinkPendingMarker.Type;

const MarkerJson = Schema.fromJsonString(LinkPendingMarker);
const encodeMarker = Schema.encodeEffect(MarkerJson);
const decodeMarker = Schema.decodeUnknownOption(MarkerJson);

const nameOf = (taskId: string) => `${PREFIX}${taskId}`;

export const makeLinkPendingMarkers = (sql: SqlClient.SqlClient) => {
  const put = Effect.fn("LinkPendingMarkers.put")(function* (
    taskId: string,
    marker: LinkPendingMarker,
  ) {
    const value = yield* encodeMarker(marker).pipe(Effect.orDie);
    yield* sql`INSERT INTO fwai_message_channel (name, value) VALUES (${nameOf(taskId)}, ${value})
      ON CONFLICT (name) DO UPDATE SET value = excluded.value`;
  });

  const get = Effect.fn("LinkPendingMarkers.get")(function* (taskId: string) {
    const rows = yield* sql<{ readonly value: string }>`
      SELECT value FROM fwai_message_channel WHERE name = ${nameOf(taskId)}`;
    return rows[0] === undefined ? null : Option.getOrNull(decodeMarker(rows[0].value));
  });

  /** Every marker, an unreadable one with what can be told of it. */
  const list = Effect.fn("LinkPendingMarkers.list")(function* () {
    const rows = yield* sql<{ readonly name: string; readonly value: string }>`
      SELECT name, value FROM fwai_message_channel
      WHERE substr(name, 1, ${PREFIX.length}) = ${PREFIX}`;
    return rows.map((row) => ({
      taskId: row.name.slice(PREFIX.length),
      marker: Option.getOrNull(decodeMarker(row.value)),
    }));
  });

  const remove = Effect.fn("LinkPendingMarkers.remove")(function* (taskId: string) {
    yield* sql`DELETE FROM fwai_message_channel WHERE name = ${nameOf(taskId)}`;
  });

  return { put, get, list, remove };
};

export type LinkPendingMarkers = ReturnType<typeof makeLinkPendingMarkers>;
