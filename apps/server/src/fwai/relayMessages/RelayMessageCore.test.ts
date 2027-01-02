import { assert, it } from "@effect/vitest";
import { defineRelayMessageType } from "@t3tools/contracts/fwai/relayApi";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import createChannelTables from "../../persistence/fwai/Migrations/027_RelayMessages.ts";
import {
  makeRelayMessageCore,
  PROMPT_BACKOFF_MAX_MS,
  RelayMessageCoreFaults,
  type RelaySyncRound,
} from "./RelayMessageCore.ts";
import * as RelayMessageTypes from "./RelayMessageTypes.ts";

// The channel core's steps driven by hand: `run` across crashes, and where `prompt` rows go.

const Text = Schema.Struct({ text: Schema.String });
const Note = defineRelayMessageType({
  type: "test.note",
  latest: false,
  maxTtlSeconds: 600,
  body: Text,
});
const Copy = defineRelayMessageType({ type: "test.copy", latest: true, body: Text });
const Grant = defineRelayMessageType({ type: "test.grant", latest: true, body: Text });
const Task = defineRelayMessageType({
  type: "test.task",
  latest: false,
  maxTtlSeconds: 600,
  body: Text,
});
const binding = { relayUrl: "https://relay.example.test", accountId: "acct", credential: "cred" };

const sqlite = Layer.effect(
  SqlClient.SqlClient,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createChannelTables;
    return sql;
  }),
).pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

const makeCore = (types: ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const core = yield* makeRelayMessageCore({
      sql,
      types: RelayMessageTypes.make(types),
      readBinding: Effect.succeed(binding),
    });
    yield* core.start();
    return core;
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto));

const crashAt = (label: string) =>
  Effect.provideService(RelayMessageCoreFaults, {
    point: (at) => (at === label ? Effect.interrupt : Effect.void),
    committed: () => Effect.void,
  });

const ids = (round: RelaySyncRound) => round.rows.map((row) => row.id);

it.effect(
  "a run interrupted before its mark commits runs again after a restart; after, never",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [label, runs] of [
        ["run.beforeMark", 2],
        ["run.beforeCommit", 2],
        ["run.afterCommit", 1],
      ] as const) {
        yield* sql`DELETE FROM fwai_message_inbox`;
        let ran = 0;
        const types = [
          RelayMessageTypes.handling({
            definition: Task,
            run: () =>
              Effect.sync(() => {
                ran += 1;
              }),
          }),
        ];
        const core = yield* makeCore(types);
        const round = (yield* core.begin())!;
        yield* core.finish(round, {
          _tag: "Ok",
          response: {
            results: [],
            receive: [
              { id: SecureRandom.uuidV4Unsafe(), type: Task.type, key: "k", body: { text: "" } },
            ],
            more: false,
          },
        });
        const [claim] = (yield* core.takeRuns()).claims;
        const crashed = yield* core.runOne(claim!).pipe(crashAt(label), Effect.exit);
        assert.isTrue(Exit.isFailure(crashed));
        // The process starts again.
        const restarted = yield* makeCore(types);
        for (const again of (yield* restarted.takeRuns()).claims) yield* restarted.runOne(again);
        assert.strictEqual(ran, runs, label);
        const left = yield* sql<{ readonly state: string }>`SELECT state FROM fwai_message_inbox`;
        assert.deepStrictEqual(
          left.map((row) => row.state),
          ["done"],
        );
      }
    }).pipe(Effect.provide(sqlite)),
);

it.effect(
  "a key with a prompt message goes first in the first request, ahead of 200 waiting, in the order written",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const core = yield* makeCore([
        RelayMessageTypes.handling({ definition: Note }),
        RelayMessageTypes.handling({ definition: Copy }),
        RelayMessageTypes.handling({ definition: Grant, prompt: true }),
      ]);
      const [older, newer] = yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let index = 0; index < 200; index++) {
            yield* core.send({ type: Note.type, key: `n${index % 7}`, body: { text: `${index}` } });
          }
          // The share's older value, written by another type, is still on its way.
          const older = yield* core.send({ type: Copy.type, key: "share", body: { text: "old" } });
          yield* core.send({ type: Note.type, key: "late", body: { text: "late" } });
          const newer = yield* core.send({ type: Grant.type, key: "share", body: { text: "" } });
          return [older, newer] as const;
        }),
      );
      const round = (yield* core.begin())!;
      assert.isTrue(round.prompt);
      assert.deepStrictEqual(ids(round).slice(0, 2), [older, newer]);
      assert.strictEqual(round.rows.length, 20);
    }).pipe(Effect.provide(sqlite)),
);

it.effect("a key with a prompt message backs off at most a minute, others up to five", () =>
  Effect.gen(function* () {
    const open = { _tag: "Ok", response: { results: [], receive: [], more: false } } as const;
    const longestWait = Effect.fn("test.longestWait")(function* (type: string) {
      const core = yield* makeCore([
        RelayMessageTypes.handling({ definition: Copy }),
        RelayMessageTypes.handling({ definition: Grant, prompt: true }),
      ]);
      yield* core.send({ type, key: "k", body: { text: "" } });
      let longest = 0;
      for (let attempt = 0; attempt < 12; attempt++) {
        const round = (yield* core.begin())!;
        yield* core.finish(round, open);
        const wait = core.nextKeyRetry()! - (yield* Clock.currentTimeMillis);
        longest = Math.max(longest, wait);
        yield* TestClock.adjust(wait);
      }
      return longest;
    }, Effect.provide(sqlite));
    assert.strictEqual(yield* longestWait(Grant.type), PROMPT_BACKOFF_MAX_MS);
    assert.strictEqual(yield* longestWait(Copy.type), 5 * 60_000);
  }),
);

it.effect(
  "every type hears when the relay cannot carry it, with nothing waiting, and only those named",
  () =>
    Effect.gen(function* () {
      const heard: Array<string> = [];
      const hears = (type: string) =>
        Effect.sync(() => {
          heard.push(type);
        });
      const core = yield* makeCore([
        RelayMessageTypes.handling({ definition: Note, onUnavailable: hears(Note.type) }),
        RelayMessageTypes.handling({ definition: Copy, onUnavailable: hears(Copy.type) }),
        RelayMessageTypes.handling({ definition: Grant }),
      ]);
      const answered = (unsupported?: ReadonlyArray<string>) =>
        ({
          _tag: "Ok",
          response: {
            results: [],
            receive: [],
            more: false,
            ...(unsupported === undefined ? {} : { unsupported }),
          },
        }) as const;
      // The relay names what it does not deliver, a type this computer lacks too.
      yield* core.finish((yield* core.begin())!, answered([Copy.type, "other.type", Copy.type]));
      assert.deepStrictEqual(heard, [Copy.type]);
      yield* core.finish((yield* core.begin())!, answered());
      assert.deepStrictEqual(heard, [Copy.type]);
      // An older relay: the outbox is empty, and every type hears it all the same.
      yield* core.finish((yield* core.begin())!, { _tag: "NotFound" });
      assert.deepStrictEqual(heard.toSorted(), [Copy.type, Copy.type, Note.type].toSorted());
    }).pipe(Effect.provide(sqlite)),
);
