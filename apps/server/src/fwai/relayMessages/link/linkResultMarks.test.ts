import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import createChannelTables from "../../../persistence/fwai/Migrations/027_RelayMessages.ts";
import { makeLinkResultMarks } from "./linkResultMarks.ts";

// Which results were handed over: a start reports again only the others.

const sqlite = Layer.effect(
  SqlClient.SqlClient,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createChannelTables;
    return sql;
  }),
).pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

const DAY = 24 * 60 * 60_000;

it.effect(
  "a result the relay could not deliver loses its mark; a day-old mark goes on a write",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const marks = makeLinkResultMarks(sql);
      const now = 10 * DAY;
      yield* marks.put("task-a", now - 1_000, "message-a");
      yield* marks.put("task-b", now - 2_000, "message-b");
      yield* marks.put("task-old", now - DAY - 1, "message-old");
      // Handed over again later, under another id: the newer one counts.
      yield* marks.put("task-b", now, "message-b2");
      const names = Effect.map(
        sql<{ readonly name: string }>`
        SELECT name FROM fwai_message_channel WHERE name LIKE 'link.result-sent:%' ORDER BY name`,
        (rows) => rows.map((row) => row.name),
      );
      // That write dropped the day-old mark, with no start in between.
      assert.deepStrictEqual(yield* names, ["link.result-sent:task-a", "link.result-sent:task-b"]);

      yield* marks.dropSentAs("message-a");
      // The id it went under before: nothing to drop.
      yield* marks.dropSentAs("message-b");
      assert.deepStrictEqual([...(yield* marks.since(now - DAY))].toSorted(), ["task-b"]);

      assert.deepStrictEqual(yield* names, ["link.result-sent:task-b"]);
    }).pipe(Effect.provide(sqlite)),
);
