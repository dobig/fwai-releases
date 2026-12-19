import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ChatBotContent from "./ChatBotContent.ts";

// A group request's side chat holds group words from the moment it is forked, before any run in
// it records the delivery: its id alone marks it.

it.effect("counts a group request's side chat as group content by its id alone", () =>
  Effect.gen(function* () {
    const content = yield* ChatBotContent.ChatBotContent;
    assert.deepStrictEqual(
      [...(yield* content.among(["chat-bot-delivery-d1", "thread-plain"]))],
      ["chat-bot-delivery-d1"],
    );
    assert.deepStrictEqual(
      [...(yield* content.among(["chat-bot-delivery-d2"]))],
      ["chat-bot-delivery-d2"],
    );
    // A topic's side chat holds every request of its topic.
    assert.deepStrictEqual(
      [...(yield* content.among(["thread-plain", "chat-bot-topic-t1"]))],
      ["chat-bot-topic-t1"],
    );
  }).pipe(Effect.provide(ChatBotContent.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);
