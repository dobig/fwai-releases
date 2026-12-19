import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";

// The SQLite store and the tests' memory store answer alike: a delivery keeps its first topic,
// a message leads to the topic that took it first, and the latest active topic lists first.

const opened = (topicId: string, scheduleId: string | null = null) => ({
  topicId,
  botId: "bot-1",
  conversationId: "group-1",
  boundThreadId: "thread-bot",
  title: `alice: ${topicId}`,
  scheduleId,
});

const line = (text: string) => ChatBotTopicStore.topicLine("alice", text);

const behaviour = (name: string, layer: Layer.Layer<ChatBotTopicStore.ChatBotTopicStore>) =>
  describe(name, () => {
    it.effect("places deliveries in topics and finds them by message, reply and task", () =>
      Effect.gen(function* () {
        const store = yield* ChatBotTopicStore.ChatBotTopicStore;
        const first = yield* store.assign({
          deliveryId: "d1",
          topic: opened("d1"),
          seqs: [10],
          line: line("review   PR 12"),
        });
        assert.strictEqual(first.threadId, "chat-bot-topic-d1");
        assert.deepStrictEqual(first.recent, [{ who: "alice", text: "review PR 12" }]);
        // Placed again (a restart): it keeps its topic, nothing else changes.
        const again = yield* store.assign({
          deliveryId: "d1",
          topic: opened("other"),
          seqs: [99],
          line: line("ignored"),
        });
        assert.strictEqual(again.topicId, "d1");
        assert.isUndefined(yield* store.get("other"));
        assert.isUndefined(yield* store.ofMessage("bot-1", 99));

        yield* TestClock.adjust("1 second");
        yield* store.noteReply("d1", 11, ChatBotTopicStore.topicLine("Helper", "Looks good."));
        assert.strictEqual((yield* store.ofMessage("bot-1", 11))?.topicId, "d1");
        assert.isUndefined(yield* store.ofMessage("bot-2", 11));

        yield* TestClock.adjust("1 second");
        yield* store.assign({
          deliveryId: "s1",
          topic: opened("s1", "task-digest"),
          seqs: [],
          line: line("digest"),
        });
        assert.strictEqual((yield* store.ofSchedule("bot-1", "task-digest"))?.topicId, "s1");
        assert.deepStrictEqual(
          (yield* store.ofBoundThread("thread-bot")).map((topic) => topic.topicId),
          ["s1", "d1"],
        );

        yield* TestClock.adjust("1 second");
        const joined = yield* store.assign({
          deliveryId: "d2",
          topic: { topicId: "d1" },
          seqs: [12],
          line: line("and the tests?"),
        });
        assert.strictEqual((yield* store.ofDelivery("d2"))?.topicId, "d1");
        assert.deepStrictEqual(
          joined.recent.map((entry) => entry.text),
          ["review PR 12", "Looks good.", "and the tests?"],
        );
        assert.deepStrictEqual(
          (yield* store.ofBoundThread("thread-bot")).map((topic) => topic.topicId),
          ["d1", "s1"],
        );

        yield* store.detachSchedule("s1");
        assert.isUndefined(yield* store.ofSchedule("bot-1", "task-digest"));
      }).pipe(Effect.provide(layer)),
    );

    it.effect("keeps a topic's latest few lines, each cut short", () =>
      Effect.gen(function* () {
        const store = yield* ChatBotTopicStore.ChatBotTopicStore;
        yield* store.assign({ deliveryId: "d1", topic: opened("d1"), seqs: [], line: line("1") });
        for (let index = 2; index <= 6; index++) {
          yield* store.noteReply("d1", null, line("x".repeat(400) + index));
        }
        const recent = (yield* store.get("d1"))!.recent;
        assert.strictEqual(recent.length, ChatBotTopicStore.TOPIC_RECENT_MAX);
        assert.isTrue(
          recent.every((entry) => entry.text.length <= ChatBotTopicStore.TOPIC_LINE_MAX),
        );
      }).pipe(Effect.provide(layer)),
    );
  });

behaviour(
  "ChatBotTopicStore (SQLite)",
  ChatBotTopicStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory), Layer.orDie),
);
behaviour("ChatBotTopicStore (memory)", ChatBotTopicStore.layerMemory);
