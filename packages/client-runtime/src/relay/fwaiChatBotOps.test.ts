import { describe, expect, it } from "@effect/vitest";
import type { ChatBotDeliverySummary } from "@t3tools/contracts";
import {
  ChatBotPermissionsTopic,
  ChatGroupTopic,
  RelayClientChatBotDeliveryRetry,
  RelayClientChatBotPermissionDecide,
  RelayMessage,
  RelayMessageRefusal,
  type RelayClientMessageResult,
  type RelayClientSyncRequest,
  type RelayClientSyncResponse,
} from "@t3tools/contracts/fwai/relayApi";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { chatFailure } from "./chatConversations.ts";
import {
  ClientOperationOffline,
  ClientOperationRefused,
  isClientOperationUnknown,
} from "./fwaiSync/clientOperationErrors.ts";
import * as FwaiClientSync from "./fwaiSync/clientSyncService.ts";
import * as ManagedRelay from "./managedRelay.ts";
import { bot, groupSummary, makeHarness, service, until } from "./testkit/chatConversations.ts";

// A group's AIs managed on the clients' message channel: a lost answer is sent again under the
// same id and runs once, what changed comes back in the same request, and the old endpoints take
// an operation only when the relay never had it.

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const T0 = "2026-12-05T10:00:00.000Z";
const failedRun: ChatBotDeliverySummary = {
  id: "d1",
  botId: "b1",
  chainId: "c1",
  hop: 0,
  triggerSeq: 2,
  rootUserId: "usr_me",
  state: "failed",
  createdAt: T0,
  updatedAt: T0,
};
const retried: ChatBotDeliverySummary = { ...failedRun, id: "d2", state: "queued", retryOf: "d1" };

const decodeMessage = Schema.decodeUnknownSync(RelayMessage);
const isRefused = Schema.is(ClientOperationRefused);
const isOffline = Schema.is(ClientOperationOffline);

const lost = () =>
  new ManagedRelay.ManagedRelayRequestFailedError({
    action: "call relay chat",
    cause: null,
    status: 500,
  });

/**
 * The relay's side: each message id runs once and its receipt answers it after, as the relay's
 * receipts do. `loseFirst` drops the first response after the operation ran.
 */
const answerOperations = (
  harness: Harness,
  run: (body: unknown) => Effect.Effect<Omit<RelayClientMessageResult, "id">>,
  options: { readonly loseFirst?: boolean } = {},
) =>
  Effect.gen(function* () {
    const receipts = new Map<string, RelayClientMessageResult>();
    const sent: Array<{ readonly id: string; readonly type: string }> = [];
    let lose = options.loseFirst === true;
    yield* Ref.set(harness.syncOperations, (raw) =>
      Effect.gen(function* () {
        const message = decodeMessage(raw);
        sent.push({ id: message.id, type: message.type });
        let result = receipts.get(message.id);
        if (result === undefined) {
          result =
            message.ttlSeconds === 0
              ? { id: message.id, refused: RelayMessageRefusal.expired }
              : { id: message.id, ...(yield* run(message.body)) };
          receipts.set(message.id, result);
        }
        if (lose) {
          lose = false;
          return yield* lost();
        }
        return result;
      }),
    );
    return { sent };
  });

const drained = Effect.gen(function* () {
  const sync = yield* FwaiClientSync.FwaiClientSync;
  for (let i = 0; i < 3; i++) {
    yield* Effect.yieldNow.pipe(Effect.repeat({ times: 40 }));
    yield* sync.idle;
  }
});

/** Keeps the group's details open, as its info screen does, so they are followed. */
const openGroup = (id: string) =>
  Effect.gen(function* () {
    const chat = yield* service;
    yield* chat.group(id).pipe(Stream.runDrain, Effect.forkScoped);
    yield* until(chat.conversations, (state) => state.loaded);
    yield* drained;
  });

const withGroup = (harness: Harness) =>
  Effect.gen(function* () {
    yield* Ref.set(harness.groups, [groupSummary("member")]);
    yield* Ref.set(harness.bots, {
      bots: [bot("b1")],
      deliveries: [],
      schedules: [],
      failedDeliveries: [failedRun],
    });
  });

/** For each request that read the owner's cards: whether it also answered an operation. */
const cardReads = (
  exchanges: ReadonlyArray<{
    readonly request: RelayClientSyncRequest;
    readonly response: RelayClientSyncResponse;
  }>,
) =>
  exchanges
    .filter((exchange) =>
      exchange.request.have.some((item) => item.topic === ChatBotPermissionsTopic.topic),
    )
    .map((exchange) => exchange.response.results.length > 0);

const oldBotCalls = (calls: ReadonlyArray<string>) =>
  calls.filter((call) => call.startsWith("update-bot:") || call === "bot-permissions");

describe("group AI management on the message channel", () => {
  it.effect("a retry whose answer was lost goes again under its id and starts the AI once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      let starts = 0;
      const relay = yield* answerOperations(
        harness,
        () =>
          Effect.gen(function* () {
            starts += 1;
            yield* Ref.update(harness.bots, (state) => ({
              ...state,
              deliveries: [retried],
              failedDeliveries: [],
            }));
            return {};
          }),
        { loseFirst: true },
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* openGroup("g1");
        const pending = yield* chat.retryBotDelivery("g1", "d1").pipe(Effect.forkScoped);
        yield* drained;
        // The first answer was lost; the engine sends the same message after its backoff.
        yield* TestClock.adjust("2 seconds");
        const response = yield* Fiber.join(pending);

        expect(starts).toBe(1);
        expect(relay.sent.map((entry) => entry.type)).toEqual([
          RelayClientChatBotDeliveryRetry.type,
          RelayClientChatBotDeliveryRetry.type,
        ]);
        expect(new Set(relay.sent.map((entry) => entry.id)).size).toBe(1);
        // What changed came back in the operation's own request, not in a second read.
        expect(response.deliveries).toEqual([retried]);
        const exchanges = yield* Ref.get(harness.exchanges);
        const answered = exchanges.find((exchange) => exchange.response.results.length > 0)!;
        expect(answered.request.have).toContainEqual({ topic: ChatGroupTopic.topic, key: "g1" });
        const groups = yield* SubscriptionRef.get(harness.calls);
        expect(oldBotCalls(groups)).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("an approval whose answer was lost goes again under its id and takes effect once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      let decisions = 0;
      const relay = yield* answerOperations(
        harness,
        () => Effect.sync(() => ((decisions += 1), {})),
        { loseFirst: true },
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* openGroup("g1");
        const pending = yield* chat
          .decideBotPermission("g1", "r1", { decision: "approve", always: ["fwai.threads.read"] })
          .pipe(Effect.forkScoped);
        yield* drained;
        yield* TestClock.adjust("2 seconds");
        const cards = yield* Fiber.join(pending);
        expect(cards).toEqual({ requests: [], silenced: [], pausedBotIds: [] });
        expect(decisions).toBe(1);
        expect(relay.sent.map((entry) => entry.type)).toEqual([
          RelayClientChatBotPermissionDecide.type,
          RelayClientChatBotPermissionDecide.type,
        ]);
        expect(new Set(relay.sent.map((entry) => entry.id)).size).toBe(1);
        expect(oldBotCalls(yield* SubscriptionRef.get(harness.calls))).toEqual([]);
        // The owner's cards come back in the approval's own request, though no list follows them.
        expect(cardReads(yield* Ref.get(harness.exchanges))).toEqual([true]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "a group whose details are not open is read back in the operation's own request, once",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ sync: "dev" });
        yield* withGroup(harness);
        yield* answerOperations(harness, () =>
          Ref.update(harness.bots, (state) => ({
            ...state,
            deliveries: [retried],
            failedDeliveries: [],
          })).pipe(Effect.as({})),
        );
        yield* Effect.gen(function* () {
          const chat = yield* service;
          const sync = yield* FwaiClientSync.FwaiClientSync;
          yield* until(chat.conversations, (state) => state.loaded);
          yield* drained;
          // A second read would fail: the answer can only be the request's own read-back.
          yield* Ref.set(harness.failBots, true);
          const response = yield* chat.retryBotDelivery("g1", "d1");
          expect(response.deliveries).toEqual([retried]);
          expect(response.failedDeliveries).toEqual([]);
          // Not followed after it: a later read of everything leaves the group out.
          yield* sync.wake("foreground");
          yield* drained;
          const groupReads = (yield* Ref.get(harness.exchanges)).filter((exchange) =>
            exchange.request.have.some((item) => item.topic === ChatGroupTopic.topic),
          );
          expect(groupReads.map((exchange) => exchange.response.results.length)).toEqual([1]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("an older push landing before the answer is not taken for it (scenario A)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      const arrived = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* answerOperations(harness, () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(arrived, undefined);
          yield* Deferred.await(release);
          yield* Ref.update(harness.bots, (state) => ({
            ...state,
            deliveries: [retried],
            failedDeliveries: [],
          }));
          return {};
        }),
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const details = yield* chat.group("g1").pipe(Stream.runDrain, Effect.forkScoped);
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        const retrying = yield* chat.retryBotDelivery("g1", "d1").pipe(Effect.forkScoped);
        yield* Deferred.await(arrived);
        // A push from before the retry (still failed, and a second AI) lands while it is out.
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-group-part",
          v: 1,
          conversationId: "g1",
          metaRevision: 5,
          bots: {
            bots: [bot("b1"), bot("b2")],
            deliveries: [],
            schedules: [],
            failedDeliveries: [failedRun],
          },
        });
        yield* chat.group("g1").pipe(
          Stream.filter((state) => state.bots.length === 2),
          Stream.take(1),
          Stream.runDrain,
        );
        // Group Info closes too, so nothing reads the group again on its own.
        yield* Fiber.interrupt(details);
        yield* Deferred.succeed(release, undefined);
        const response = yield* Fiber.join(retrying);
        expect(response.deliveries).toEqual([retried]);
        expect(response.failedDeliveries).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a list read racing an answer does not answer for it (scenario B)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      const arrived = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // The pause reaches the relay and waits there, so a list read is answered before it runs.
      yield* answerOperations(harness, () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(arrived, undefined);
          yield* Deferred.await(release);
          yield* Ref.update(harness.botCards, (cards) => ({ ...cards, pausedBotIds: ["b1"] }));
          return {};
        }),
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        const pausing = yield* chat.pauseBotPermissions("g1", "b1", true).pipe(Effect.forkScoped);
        yield* Deferred.await(arrived);
        // Read and applied while the pause is out; it stops following the cards after.
        const listed = yield* chat.botPermissionRequests;
        expect(listed.pausedBotIds).toEqual([]);
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(pausing)).pausedBotIds).toEqual(["b1"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("once it ran, a failed read after it is unknown, never the operation failing", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      // This relay cannot read these back, so the answer needs a read of its own.
      yield* Ref.set(
        harness.syncUnsupported,
        new Set([ChatGroupTopic.topic, ChatBotPermissionsTopic.topic]),
      );
      let ran = 0;
      yield* answerOperations(harness, () => Effect.sync(() => ((ran += 1), {})));
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* openGroup("g1");
        yield* chat.botPermissionRequests;
        yield* Ref.set(harness.failBots, true);
        yield* Ref.set(harness.failCards, true);
        // What is held is from before it, so it is not the answer either.
        const bots = yield* chat.updateBot("g1", "b1", { paused: true }).pipe(Effect.flip);
        const cards = yield* chat.pauseBotPermissions("g1", "b1", true).pipe(Effect.flip);
        const decided = yield* chat
          .decideBotPermission("g1", "r1", { decision: "deny" })
          .pipe(Effect.flip);
        expect([bots, cards, decided].map(chatFailure)).toEqual(["unknown", "unknown", "unknown"]);
        expect(ran).toBe(3);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a refusal is the old endpoint's, in the same words", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      let code = "not_allowed";
      yield* answerOperations(harness, () => Effect.succeed({ refused: code }));
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* openGroup("g1");
        const refused = yield* chat.updateBot("g1", "b1", { paused: true }).pipe(Effect.flip);
        expect(isRefused(refused)).toBe(true);
        expect(chatFailure(refused)).toBe("not_allowed");
        code = "chat_bot_not_found";
        const missing = yield* chat.updateBot("g1", "b1", { paused: true }).pipe(Effect.flip);
        expect(chatFailure(missing)).toBe("bot_not_found");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("without a network it says so at once and sends nothing", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      const relay = yield* answerOperations(harness, () => Effect.succeed({}));
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* openGroup("g1");
        yield* Ref.set(harness.online, false);
        const failure = yield* chat.retryBotDelivery("g1", "d1").pipe(Effect.flip);
        expect(isOffline(failure)).toBe(true);
        expect(chatFailure(failure)).toBe("no_network");
        yield* drained;
        expect(relay.sent).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a body the channel cannot take fails as the old endpoint's, unsent", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      const relay = yield* answerOperations(harness, () => Effect.succeed({}));
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* openGroup("g1");
        for (const name of ["   ", "x".repeat(41)]) {
          const exit = yield* Effect.exit(chat.updateBot("g1", "b1", { name }));
          expect(Exit.isFailure(exit) && exit.cause.reasons[0]?._tag).toBe("Fail");
          expect(chatFailure(yield* chat.updateBot("g1", "b1", { name }).pipe(Effect.flip))).toBe(
            "failed",
          );
        }
        yield* drained;
        expect(relay.sent).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("with no answer inside its minute it is unknown, never failed, and closed after", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ sync: "dev" });
      yield* withGroup(harness);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* openGroup("g1");
        // The relay takes the requests but never concludes the operation.
        const pending = yield* chat.stopBotChain("g1", "c1").pipe(Effect.flip, Effect.forkScoped);
        yield* drained;
        yield* TestClock.adjust("61 seconds");
        const failure = yield* Fiber.join(pending);
        expect(isClientOperationUnknown(failure)).toBe(true);
        // Past its ttl the same message goes out with none left, so a late original never runs.
        const sent = (yield* Ref.get(harness.exchanges)).flatMap((exchange) =>
          exchange.request.send.map((raw) => decodeMessage(raw)),
        );
        yield* TestClock.adjust("61 seconds");
        const closing = (yield* Ref.get(harness.exchanges)).flatMap((exchange) =>
          exchange.request.send.map((raw) => decodeMessage(raw)),
        );
        expect(new Set(closing.map((message) => message.id)).size).toBe(1);
        expect(closing.at(-1)!.ttlSeconds).toBe(0);
        expect(sent.length).toBeGreaterThan(0);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  describe("the old endpoints", () => {
    it.effect("take every operation with the switch off, and the channel is never asked", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* withGroup(harness);
        yield* Effect.gen(function* () {
          const chat = yield* service;
          const response = yield* chat.updateBot("g1", "b1", { paused: true });
          expect(response.bots[0]!.status).toBe("paused");
          const calls = yield* SubscriptionRef.get(harness.calls);
          expect(oldBotCalls(calls)).toEqual(['update-bot:b1:{"paused":true}']);
          expect(calls.filter((call) => call.startsWith("sync:"))).toEqual([]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect("take an operation an older relay (404) never had", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ sync: "dev" });
        yield* withGroup(harness);
        yield* Ref.set(harness.syncClosed, true);
        yield* Effect.gen(function* () {
          const chat = yield* service;
          const response = yield* chat.updateBot("g1", "b1", { paused: true });
          expect(response.bots[0]!.status).toBe("paused");
          expect(oldBotCalls(yield* SubscriptionRef.get(harness.calls))).toEqual([
            'update-bot:b1:{"paused":true}',
          ]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect("take an operation the relay does not serve (`unsupported`)", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ sync: "dev" });
        yield* withGroup(harness);
        yield* answerOperations(harness, () =>
          Effect.succeed({ refused: RelayMessageRefusal.unsupported }),
        );
        yield* Effect.gen(function* () {
          const chat = yield* service;
          yield* openGroup("g1");
          const response = yield* chat.updateBot("g1", "b1", { paused: true });
          expect(response.bots[0]!.status).toBe("paused");
          expect(oldBotCalls(yield* SubscriptionRef.get(harness.calls))).toEqual([
            'update-bot:b1:{"paused":true}',
          ]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect("never take one that was sent without an answer first: it is unknown", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ sync: "dev" });
        yield* withGroup(harness);
        // The request may have reached the relay; then it answers 404 (rolled back).
        yield* Ref.set(harness.syncOperations, () => Effect.fail(lost()));
        yield* Effect.gen(function* () {
          const chat = yield* service;
          yield* openGroup("g1");
          const pending = yield* chat
            .updateBot("g1", "b1", { paused: true })
            .pipe(Effect.flip, Effect.forkScoped);
          yield* drained;
          yield* Ref.set(harness.syncClosed, true);
          yield* TestClock.adjust("2 seconds");
          const failure = yield* Fiber.join(pending);
          expect(isClientOperationUnknown(failure)).toBe(true);
          expect(oldBotCalls(yield* SubscriptionRef.get(harness.calls))).toEqual([]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );
  });
});
