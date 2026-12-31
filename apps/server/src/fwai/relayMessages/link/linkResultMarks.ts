import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// fwai: results handed over (the relay took the `link.result`, or the peer answered its old-path
// envelope), so a start reports again only the others: `link.result-sent:<taskId>` = `<epoch
// ms>|<id it went under>` in `fwai_message_channel`. An undelivered one loses its mark. Marks are
// kept a day, as long as a start looks back; each write and each start drop older ones.

const PREFIX = "link.result-sent:";
const KEPT_MS = 24 * 60 * 60 * 1000;

export const makeLinkResultMarks = (sql: SqlClient.SqlClient) => {
  /** Inside the caller's transaction, if any. */
  const put = Effect.fn("LinkResultMarks.put")(function* (
    taskId: string,
    atMs: number,
    sentAs: string,
  ) {
    yield* sql`DELETE FROM fwai_message_channel WHERE name LIKE ${`${PREFIX}%`}
      AND CAST(substr(value, 1, instr(value, '|') - 1) AS INTEGER) < ${atMs - KEPT_MS}`;
    yield* sql`INSERT INTO fwai_message_channel (name, value)
      VALUES (${`${PREFIX}${taskId}`}, ${`${atMs}|${sentAs}`})
      ON CONFLICT (name) DO UPDATE SET value = excluded.value`;
  });

  /** The relay could not deliver what went under `sentAs`: its task is reported again at start. */
  const dropSentAs = Effect.fn("LinkResultMarks.dropSentAs")(function* (sentAs: string) {
    yield* sql`DELETE FROM fwai_message_channel
      WHERE name LIKE ${`${PREFIX}%`} AND substr(value, instr(value, '|') + 1) = ${sentAs}`;
  });

  /** Tasks marked at or after `sinceMs`; older marks go, as their tasks are no longer reported. */
  const since = Effect.fn("LinkResultMarks.since")(function* (sinceMs: number) {
    const rows = yield* sql<{ readonly name: string; readonly value: string }>`
      SELECT name, value FROM fwai_message_channel WHERE name LIKE ${`${PREFIX}%`}`;
    const kept = new Set<string>();
    for (const row of rows) {
      const atMs = Number(row.value.slice(0, row.value.indexOf("|")));
      if (atMs >= sinceMs) kept.add(row.name.slice(PREFIX.length));
      else yield* sql`DELETE FROM fwai_message_channel WHERE name = ${row.name}`;
    }
    return kept;
  });

  return { put, dropSentAs, since };
};
