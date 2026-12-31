import { assert, it } from "@effect/vitest";
import { defineRelayMessageType } from "@t3tools/contracts/fwai/relayApi";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import createChannelTables from "../../persistence/fwai/Migrations/027_RelayMessages.ts";
import {
  BACKGROUND_PER_GROUP_PER_MINUTE,
  BACKGROUND_PER_MINUTE,
  makeRelayMessageCore,
  type RelaySyncOutcome,
  type RelaySyncRound,
} from "./RelayMessageCore.ts";
import * as RelayMessageTypes from "./RelayMessageTypes.ts";

// Catch-up rows (`background`): paced under the relay's limits, every attempt counted, quiet for
// the rest of the minute the process before sent catch-up in, and for a group's minute after the
// relay left one of its rows open, and never ahead of a new message on their key.

const Text = Schema.Struct({ text: Schema.String });
const Note = defineRelayMessageType({
  type: "test.note",
  latest: false,
  maxTtlSeconds: 3_600,
  body: Text,
});
const Copy = defineRelayMessageType({ type: "test.copy", latest: true, body: Text });
const Task = defineRelayMessageType({
  type: "test.task",
  latest: false,
  maxTtlSeconds: 3_600,
  body: Text,
});
const binding = { relayUrl: "https://relay.example.test", accountId: "acct", credential: "cred" };
const MINUTE = 60_000;

const sqlite = Layer.effect(
  SqlClient.SqlClient,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createChannelTables;
    return sql;
  }),
).pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

const makeCore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const core = yield* makeRelayMessageCore({
    sql,
    types: RelayMessageTypes.make([
      RelayMessageTypes.handling({ definition: Note }),
      RelayMessageTypes.handling({ definition: Copy }),
      RelayMessageTypes.handling({ definition: Task, prompt: true }),
    ]),
    readBinding: Effect.succeed(binding),
  });
  yield* core.start();
  return core;
}).pipe(Effect.provide(SecureRandom.layerWebCrypto));

const catchUp = (core: Core, key: string, text: string, group: string, type = Note.type) =>
  core.send({ type, key, body: { text }, background: group });

type Core = Effect.Success<typeof makeCore>;

/** The relay takes every row it got. */
const acceptAll = (round: RelaySyncRound): RelaySyncOutcome => ({
  _tag: "Ok",
  response: {
    results: round.rows.map((row) => ({ id: row.id })),
    receive: [],
    more: false,
  },
});

/** The relay is over its limit: no row gets a conclusion, so each goes again. */
const limited: RelaySyncOutcome = {
  _tag: "Ok",
  response: { results: [], receive: [], more: false },
};

const bodyOf = (round: RelaySyncRound, id: string) =>
  (round.request.send.find((sent) => (sent as { id: string }).id === id) as { body: unknown })
    .body as { readonly text: string };

/** Rounds until nothing more goes now: what each sent, in order. */
const drain = Effect.fn("test.drain")(function* (
  core: Core,
  answer: (round: RelaySyncRound) => RelaySyncOutcome,
) {
  const sent: Array<string> = [];
  for (;;) {
    const round = (yield* core.begin())!;
    for (const row of round.rows) sent.push(bodyOf(round, row.id).text);
    yield* core.finish(round, answer(round));
    if (round.rows.length === 0) return sent;
  }
});

it.effect(
  "a start within a minute of the last catch-up waits out that minute; later ones do not",
  () =>
    Effect.gen(function* () {
      const first = yield* makeCore;
      yield* catchUp(first, "a", "a", "group");
      assert.deepStrictEqual(yield* drain(first, acceptAll), ["a"]);
      const sentAt = yield* Clock.currentTimeMillis;
      // A restart 10 s later: the relay's minute still counts what the process before sent.
      yield* TestClock.adjust(10_000);
      const second = yield* makeCore;
      yield* catchUp(second, "b", "b", "group");
      yield* second.send({ type: Note.type, key: "new", body: { text: "new" } });
      assert.deepStrictEqual(yield* drain(second, acceptAll), ["new"]);
      assert.strictEqual(second.nextKeyRetry(), sentAt + MINUTE);
      yield* TestClock.adjust(sentAt + MINUTE - (yield* Clock.currentTimeMillis));
      assert.deepStrictEqual(yield* drain(second, acceptAll), ["b"]);

      // Long after: catch-up goes at once.
      yield* TestClock.adjust(5 * MINUTE);
      const third = yield* makeCore;
      yield* catchUp(third, "c", "c", "group");
      assert.deepStrictEqual(yield* drain(third, acceptAll), ["c"]);

      // A clock set back an hour holds catch-up for a minute, not the hour.
      yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 60 * MINUTE);
      const fourth = yield* makeCore;
      yield* catchUp(fourth, "d", "d", "group");
      assert.deepStrictEqual(yield* drain(fourth, acceptAll), []);
      assert.strictEqual(fourth.nextKeyRetry(), (yield* Clock.currentTimeMillis) + MINUTE);
      yield* TestClock.adjust(MINUTE);
      assert.deepStrictEqual(yield* drain(fourth, acceptAll), ["d"]);
    }).pipe(Effect.provide(sqlite)),
);

it.effect("catch-up goes at most 60 a minute and 5 per group, so new rows keep the rest", () =>
  Effect.gen(function* () {
    const core = yield* makeCore;
    const sql = yield* SqlClient.SqlClient;
    const groups = 16;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (let index = 0; index < 200; index++) {
          yield* catchUp(core, `catch-up-${index}`, `catch-up ${index}`, `group-${index % groups}`);
        }
      }),
    );
    // A new task, written after all of them.
    yield* core.send({ type: Task.type, key: "new-task", body: { text: "task" } });
    const first = (yield* core.begin())!;
    assert.isTrue(first.prompt);
    assert.strictEqual(bodyOf(first, first.rows[0]!.id).text, "task");
    yield* core.finish(first, acceptAll(first));

    const minute = first.rows.slice(1).map((row) => bodyOf(first, row.id).text);
    minute.push(...(yield* drain(core, acceptAll)));
    assert.strictEqual(minute.length, BACKGROUND_PER_MINUTE);
    const perGroup = new Map<number, number>();
    for (const text of minute) {
      const group = Number(text.split(" ")[1]) % groups;
      perGroup.set(group, (perGroup.get(group) ?? 0) + 1);
    }
    assert.isTrue(
      [...perGroup.values()].every((count) => count <= BACKGROUND_PER_GROUP_PER_MINUTE),
    );

    // New rows still go at once, ahead of nothing they wait on.
    yield* core.send({ type: Note.type, key: "new-note", body: { text: "new note" } });
    assert.deepStrictEqual(yield* drain(core, acceptAll), ["new note"]);

    // One retry when the minute ends, never a poll before.
    const retry = core.nextKeyRetry()!;
    assert.strictEqual(retry - (yield* Clock.currentTimeMillis), MINUTE);
    let sent = minute.length;
    while (sent < 200) {
      yield* TestClock.adjust(core.nextKeyRetry()! - (yield* Clock.currentTimeMillis));
      const next = yield* drain(core, acceptAll);
      assert.isTrue(next.length > 0 && next.length <= BACKGROUND_PER_MINUTE);
      sent += next.length;
    }
    assert.strictEqual(sent, 200);
    assert.strictEqual(core.nextKeyRetry(), null);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("a catch-up row the relay left open rests its group for the minute; others go on", () =>
  Effect.gen(function* () {
    const core = yield* makeCore;
    const start = yield* Clock.currentTimeMillis;
    // Another computer of the group filled the relay's count for it: this row is limited.
    yield* catchUp(core, "a0", "a0", "busy");
    assert.deepStrictEqual(yield* drain(core, () => limited), ["a0"]);
    for (let index = 1; index < 3; index++) yield* catchUp(core, `a${index}`, `a${index}`, "busy");
    yield* catchUp(core, "b0", "b0", "quiet");
    // Its backoff ends within seconds; the group still rests, and only the other group goes.
    yield* TestClock.adjust(2_000);
    assert.deepStrictEqual(yield* drain(core, acceptAll), ["b0"]);
    // New rows of the group are not held.
    yield* core.send({ type: Task.type, key: "t", body: { text: "new task" } });
    assert.deepStrictEqual(yield* drain(core, acceptAll), ["new task"]);
    assert.strictEqual(core.nextKeyRetry(), start + MINUTE);
    yield* TestClock.adjust(start + MINUTE - (yield* Clock.currentTimeMillis));
    assert.deepStrictEqual(yield* drain(core, acceptAll), ["a0", "a1", "a2"]);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("25 catch-up stops on one key never go ahead of a new task and stop on it", () =>
  Effect.gen(function* () {
    const core = yield* makeCore;
    for (let index = 0; index < 25; index++) {
      yield* catchUp(core, "thread", `old stop ${index}`, "group", Task.type);
    }
    // The first five went before the new work came; the rest wait for the minute.
    assert.strictEqual((yield* drain(core, acceptAll)).length, BACKGROUND_PER_GROUP_PER_MINUTE);
    // A new task and its stop, on the same key, right away.
    yield* core.send({ type: Task.type, key: "thread", body: { text: "new task" } });
    const round = (yield* core.begin())!;
    assert.isTrue(round.prompt);
    assert.deepStrictEqual(
      round.rows.map((row) => bodyOf(round, row.id).text),
      ["new task"],
    );
    yield* core.finish(round, acceptAll(round));
    yield* core.send({ type: Task.type, key: "thread", body: { text: "new stop" } });
    // Nothing more of the catch-up in this minute, however many rounds the new rows bring.
    assert.deepStrictEqual(yield* drain(core, acceptAll), ["new stop"]);
    let sent = BACKGROUND_PER_GROUP_PER_MINUTE;
    while (sent < 25) {
      yield* TestClock.adjust(core.nextKeyRetry()! - (yield* Clock.currentTimeMillis));
      const next = yield* drain(core, acceptAll);
      assert.strictEqual(next.length, Math.min(BACKGROUND_PER_GROUP_PER_MINUTE, 25 - sent));
      assert.deepStrictEqual(
        next,
        next.map((_, index) => `old stop ${sent + index}`),
      );
      sent += next.length;
    }
  }).pipe(Effect.provide(sqlite)),
);

it.effect("with budget left, catch-up stops step aside for a new row and follow it, paced", () =>
  Effect.gen(function* () {
    const core = yield* makeCore;
    for (let index = 0; index < 8; index++) {
      yield* catchUp(core, "thread", `old stop ${index}`, "group", Task.type);
    }
    yield* core.send({ type: Task.type, key: "thread", body: { text: "new task" } });
    const round = (yield* core.begin())!;
    assert.deepStrictEqual(
      round.rows.map((row) => bodyOf(round, row.id).text),
      ["new task"],
    );
    // They stepped aside for it: another round follows at once.
    assert.isTrue(round.full);
    yield* core.finish(round, acceptAll(round));
    assert.deepStrictEqual(
      yield* drain(core, acceptAll),
      Array.from({ length: BACKGROUND_PER_GROUP_PER_MINUTE }, (_, index) => `old stop ${index}`),
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("a catch-up copy on a key goes along with a new row behind it; events stay paced", () =>
  Effect.gen(function* () {
    const core = yield* makeCore;
    for (let index = 0; index < BACKGROUND_PER_GROUP_PER_MINUTE; index++) {
      yield* catchUp(core, `fill-${index}`, `fill ${index}`, "group");
    }
    assert.strictEqual((yield* drain(core, acceptAll)).length, BACKGROUND_PER_GROUP_PER_MINUTE);
    // A catch-up stop, view and note on one key: the stop a `prompt` type, but paced like any.
    yield* catchUp(core, "k", "old stop", "group", Task.type);
    yield* catchUp(core, "k", "old view", "group", Copy.type);
    yield* catchUp(core, "k", "old note", "group");
    const idle = (yield* core.begin())!;
    assert.isFalse(idle.prompt);
    assert.deepStrictEqual(idle.rows, []);
    yield* core.finish(idle, acceptAll(idle));

    // A new task: the view goes along, in order; the stop and note wait for the minute.
    yield* core.send({ type: Task.type, key: "k", body: { text: "new task" } });
    assert.deepStrictEqual(yield* drain(core, acceptAll), ["old view", "new task"]);
    yield* TestClock.adjust(core.nextKeyRetry()! - (yield* Clock.currentTimeMillis));
    assert.deepStrictEqual(yield* drain(core, acceptAll), ["old stop", "old note"]);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("a catch-up copy that replaces one not yet sent goes as that one would have", () =>
  Effect.gen(function* () {
    const core = yield* makeCore;
    for (let index = 0; index < BACKGROUND_PER_MINUTE; index++) {
      yield* catchUp(
        core,
        `fill-${index}`,
        `fill ${index}`,
        `group-${index % (BACKGROUND_PER_MINUTE / BACKGROUND_PER_GROUP_PER_MINUTE)}`,
      );
    }
    assert.strictEqual((yield* drain(core, acceptAll)).length, BACKGROUND_PER_MINUTE);
    yield* core.send({ type: Copy.type, key: "view", body: { text: "fresh" } });
    yield* catchUp(core, "view", "again", "group-99", Copy.type);
    yield* catchUp(core, "other", "only catch-up", "group-99", Copy.type);
    assert.deepStrictEqual(yield* drain(core, acceptAll), ["again"]);
  }).pipe(Effect.provide(sqlite)),
);
