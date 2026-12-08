import { assert, describe, it } from "@effect/vitest";
import { ThreadId, type ChatBot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0010 from "../persistence/fwai/Migrations/010_ChatBotThreads.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { retiredChatBotThreadIds } from "./ChatBotBindings.ts";
import * as ChatBotStore from "./ChatBotStore.ts";

// The record of every thread a group AI was bound to, the revision clients follow, and the
// retired threads the sidebar keeps in Settled.

const bot = (id: string, threadId: string, status: ChatBot["status"] = "active"): ChatBot => ({
  id,
  conversationId: "group-1",
  name: id,
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: "environment-1" as ChatBot["environmentId"],
  threadId: ThreadId.make(threadId),
  status,
  pausedReason: null,
  policy: {
    mentionPolicy: "all_members",
    selectedUserIds: [],
    runtimeModeCeiling: null,
    allowSchedules: true,
  },
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: "2026-12-01T00:00:00.000Z",
});

const revision = (store: ChatBotStore.ChatBotStore["Service"]) =>
  Stream.runHead(store.changes).pipe(Effect.map(Option.getOrThrow));

const behaviour = (name: string, layer: Layer.Layer<ChatBotStore.ChatBotStore>) =>
  describe(name, () => {
    it.effect("keeps a removed bot's thread after the relay forgets the bot", () =>
      Effect.gen(function* () {
        const store = yield* ChatBotStore.ChatBotStore;
        yield* store.replaceBots([bot("b1", "t1"), bot("b2", "t2", "removed")]);
        yield* store.replaceBots([bot("b1", "t1")]);
        assert.deepStrictEqual([...(yield* store.botThreadIds)].toSorted(), ["t1", "t2"]);
      }).pipe(Effect.provide(layer)),
    );

    it.effect("moves its revision only when the bots or their threads change", () =>
      Effect.gen(function* () {
        const store = yield* ChatBotStore.ChatBotStore;
        const start = yield* revision(store);
        yield* store.replaceBots([bot("b1", "t1")]);
        const added = yield* revision(store);
        assert.isAbove(added, start);
        yield* store.replaceBots([bot("b1", "t1")]);
        assert.strictEqual(yield* revision(store), added, "the same list again moves nothing");
        yield* store.replaceBots([bot("b1", "t1", "paused")]);
        const paused = yield* revision(store);
        assert.isAbove(paused, added);
        yield* store.markInvalid("b1");
        const invalid = yield* revision(store);
        assert.isAbove(invalid, paused);
        assert.strictEqual((yield* store.bots)[0]?.status, "invalid");
        yield* store.markInvalid("b1");
        assert.strictEqual(yield* revision(store), invalid);
      }).pipe(Effect.provide(layer)),
    );
  });

behaviour(
  "ChatBotStore (sqlite)",
  ChatBotStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory), Layer.orDie),
);
behaviour("ChatBotStore (memory)", ChatBotStore.layerMemory);

it.effect("the migration records the threads bots and deliveries already used", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The state before migration 10: bots and deliveries, no record of their threads.
    yield* sql`DROP TABLE fwai_chat_bot_threads`;
    yield* sql`
      INSERT INTO fwai_chat_bots (bot_id, thread_id, payload_json)
      VALUES ('b1', 't-bot', '{}'), ('b2', 't-shared', '{}')
    `;
    yield* sql`
      INSERT INTO fwai_chat_bot_deliveries
        (delivery_id, bot_id, thread_id, state, envelope_json, created_at, updated_at)
      VALUES
        ('d1', 'gone', 't-delivery', 'done', '{}', '2026-01-01', '2026-01-01'),
        ('d2', 'b2', 't-shared', 'done', '{}', '2026-01-01', '2026-01-01')
    `;
    yield* Migration0010;
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM fwai_chat_bot_threads ORDER BY thread_id
    `;
    assert.deepStrictEqual(
      rows.map((row) => row.thread_id),
      ["t-bot", "t-delivery", "t-shared"],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

describe("retiredChatBotThreadIds", () => {
  it("lists recorded threads no live bot holds", () => {
    assert.deepStrictEqual(
      retiredChatBotThreadIds(
        [
          bot("b1", "t1"),
          bot("b2", "t2", "invalid"),
          bot("b3", "t3", "removed"),
          bot("b4", "t4", "paused"),
        ],
        ["t1", "t2", "t3", "t4", "t5"],
      ),
      ["t2", "t3", "t5"].map((id) => ThreadId.make(id)),
    );
  });

  it("keeps a thread live while any of its bots is", () => {
    assert.deepStrictEqual(
      retiredChatBotThreadIds([bot("b1", "t1", "removed"), bot("b2", "t1")], ["t1"]),
      [],
    );
  });
});
