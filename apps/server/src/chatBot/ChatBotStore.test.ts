import { assert, it } from "@effect/vitest";
import { ThreadId, type ChatBotEnvelope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ChatBotStore from "./ChatBotStore.ts";

const envelope = (deliveryId: string): ChatBotEnvelope => ({
  deliveryId,
  bot: {
    id: "bot-1",
    name: "Helper",
    threadId: ThreadId.make("thread-bot"),
    policy: {
      mentionPolicy: "all_members",
      selectedUserIds: [],
      runtimeModeCeiling: null,
      allowSchedules: true,
    },
  },
  conversation: { id: "group-1", title: null },
  chain: { id: "chain-1", hop: 1 },
  triggerSeq: 1,
  trigger: { kind: "user", userId: "alice", username: null, external: false },
  rootUser: { userId: "alice", username: null, external: false },
  context: [],
  omittedCount: 0,
  expiresAt: "2099-01-01T00:00:00.000Z",
});

const layer = ChatBotStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

it.effect("holds a delivery once and keeps its row after it ends", () =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    assert.isTrue(yield* store.hold(envelope("d1")));
    assert.isFalse(yield* store.hold(envelope("d1")));
    yield* store.update("d1", { state: "running", runId: "run-1", mentionBotIds: ["bot-2"] });
    yield* store.update("d1", { mentionBotIds: [] });
    const row = yield* store.get("d1");
    assert.deepStrictEqual(
      { state: row?.state, runId: row?.runId, mentions: row?.mentionBotIds },
      { state: "running", runId: "run-1", mentions: [] },
    );
    yield* store.update("d1", { state: "done" });
    assert.deepStrictEqual(yield* store.open, []);
    assert.isFalse(yield* store.hold(envelope("d1")), "a finished delivery never runs again");
  }).pipe(Effect.provide(layer)),
);
