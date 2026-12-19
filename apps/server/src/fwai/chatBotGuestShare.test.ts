import { assert, it } from "@effect/vitest";
import { type ChatBot, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ChatBotStore from "../chatBot/ChatBotStore.ts";
import * as ThreadAccessPolicy from "../threadShare/ThreadAccessPolicy.ts";
import * as FwaiCallAuthorization from "./ws/FwaiCallAuthorization.ts";
import { GROUP_AI_GUEST_LINK_MESSAGE } from "./chatBotGuestShare.ts";

// A guest link on a group AI's thread would let anyone with it read group members' words.

const bots = (entries: ReadonlyArray<Pick<ChatBot, "threadId" | "status">>) =>
  Layer.mock(ChatBotStore.ChatBotStore)({
    bots: Effect.succeed(
      entries.map((entry, index) => ({ id: `bot-${index}`, ...entry })) as never,
    ),
  });

/** What the connection's per-call check says to `guestShare.create` for a thread. */
const authorize = (threadId: string) =>
  FwaiCallAuthorization.FwaiCallAuthorization.use((authorization) =>
    authorization.authorize(WS_METHODS.guestShareCreate, { threadId }),
  ).pipe(
    FwaiCallAuthorization.provide(undefined),
    Effect.result,
    Effect.map((result) => (result._tag === "Failure" ? result.failure.message : "allowed")),
  );

const policy = Layer.mock(ThreadAccessPolicy.ThreadAccessPolicy)({
  authorizeCall: () => Effect.void,
});

it.effect("refuses a guest link on a live group AI's thread, and allows the rest", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* authorize("thread-bot"), GROUP_AI_GUEST_LINK_MESSAGE);
    // A request's side chat holds the group's words too.
    assert.strictEqual(yield* authorize("chat-bot-delivery-d1"), GROUP_AI_GUEST_LINK_MESSAGE);
    assert.strictEqual(yield* authorize("chat-bot-topic-t1"), GROUP_AI_GUEST_LINK_MESSAGE);
    assert.strictEqual(yield* authorize("thread-removed"), "allowed");
    assert.strictEqual(yield* authorize("thread-plain"), "allowed");
  }).pipe(
    Effect.provide(
      Layer.merge(
        policy,
        bots([
          { threadId: "thread-bot" as never, status: "active" },
          { threadId: "thread-removed" as never, status: "removed" },
        ]),
      ),
    ),
  ),
);

it.effect(
  "allows guest links where no chat bot store is wired, except on a request's side chat",
  () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* authorize("thread-bot"), "allowed");
      // A request's side chat is known by its id alone.
      assert.strictEqual(yield* authorize("chat-bot-delivery-d1"), GROUP_AI_GUEST_LINK_MESSAGE);
      assert.isTrue(Option.isNone(yield* Effect.serviceOption(ChatBotStore.ChatBotStore)));
    }).pipe(Effect.provide(policy)),
);
