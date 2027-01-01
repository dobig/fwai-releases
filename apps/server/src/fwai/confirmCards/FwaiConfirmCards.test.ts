import { expect, it } from "@effect/vitest";
import {
  type AuthAccountPrincipal,
  FWAI_CONFIRM_CARD_EXPIRY_MS,
  FWAI_CONFIRM_CARD_SHORT_WAIT_MS,
  type FwaiConfirmCardError,
  type FwaiConfirmCardId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as FwaiConfirmCards from "./FwaiConfirmCards.ts";

const claude = ProviderInstanceId.make("claude-main");
const fx = ProviderInstanceId.make("fx-main");
const threadId = ThreadId.make("thread-owner");

const layer = FwaiConfirmCards.layer.pipe(
  Layer.provide(
    Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: (id) =>
          Effect.succeed({ driverKind: id === claude ? "claudeAgent" : "fx" } as never),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.die("unused"),
      }),
    ),
  ),
);

const call = (providerInstanceId: ProviderInstanceId, args: Record<string, unknown> = {}) => ({
  tool: "t3_mcp_server_update",
  args: { name: "github", ...args },
  permissions: ["fwai.settings.scripts" as const],
  caller: { threadId, providerInstanceId },
});

const owner = {};
const collaborator = {
  principal: { accountId: "bob", shareIds: ["share-1"] } as unknown as AuthAccountPrincipal,
};

/** Waits until a card is open, then returns it. */
const openCard = Effect.fn(function* (service: FwaiConfirmCards.FwaiConfirmCards["Service"]) {
  const snapshot = yield* service.changes.pipe(
    Stream.filter((next) => next.cards.length > 0),
    Stream.runHead,
  );
  if (snapshot._tag !== "Some") return yield* Effect.die("no card");
  return snapshot.value.cards[0]!;
});

it.effect("the owner's approval lets the waiting call go ahead; a denial refuses it", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    for (const decision of ["approve", "deny"] as const) {
      const waiting = yield* service.confirm(call(claude)).pipe(Effect.forkChild);
      const card = yield* openCard(service);
      // The text is the server's: the tool, the permission and what approving it keeps doing.
      expect(card.tool).toBe("t3_mcp_server_update");
      expect(card.permissions).toEqual(["fwai.settings.scripts"]);
      expect(card.lasting).toBe(true);
      expect(card.summary).toContain("keeps working");
      yield* service.answer(owner, { cardId: card.cardId, decision });
      expect(yield* Fiber.join(waiting)).toBe(decision === "approve" ? "approved" : "denied");
      expect(yield* service.pending).toEqual([]);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("how a card ended can be told, also when two answer it at once", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const end = Effect.fnUntraced(function* (
      by: (cardId: FwaiConfirmCardId) => Effect.Effect<unknown, FwaiConfirmCardError>,
    ) {
      yield* service.confirm(call(claude)).pipe(Effect.forkChild);
      const { cardId } = yield* openCard(service);
      expect(yield* service.endOf(cardId)).toBeNull();
      yield* by(cardId);
      return yield* service.endOf(cardId);
    });
    const answer = (decision: "approve" | "deny") => (cardId: FwaiConfirmCardId) =>
      service.answer(owner, { cardId, decision });
    expect(yield* end(answer("approve"))).toBe("approved");
    expect(yield* end(answer("deny"))).toBe("denied");
    expect(yield* end(service.withdraw)).toBe("withdrawn");
    expect(yield* end(() => TestClock.adjust(FWAI_CONFIRM_CARD_EXPIRY_MS))).toBe("expired");
    expect(
      yield* end((cardId) =>
        Effect.gen(function* () {
          const results = yield* Effect.forEach(
            ["approve", "deny"] as const,
            (decision) => Effect.exit(answer(decision)(cardId)),
            { concurrency: "unbounded" },
          );
          expect(results.map(({ _tag }) => _tag)).toEqual(["Success", "Failure"]);
        }),
      ),
    ).toBe("approved");
  }).pipe(Effect.provide(layer)),
);

it.effect("a card nobody answers for an hour is a denial", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const waiting = yield* service.confirm(call(claude)).pipe(Effect.forkChild);
    yield* openCard(service);
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_EXPIRY_MS);
    expect(yield* Fiber.join(waiting)).toBe("denied");
    expect(yield* service.pending).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "an ACP driver's call ends before its client gives up; approving lets the retry pass",
  () =>
    Effect.gen(function* () {
      const service = yield* FwaiConfirmCards.FwaiConfirmCards;
      const waiting = yield* service.confirm(call(fx)).pipe(Effect.forkChild);
      const card = yield* openCard(service);
      yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
      expect(yield* Fiber.join(waiting)).toBe("pending_retry");
      // The card stays for the owner, and approving it pre-approves that call only.
      expect((yield* service.pending).map((open) => open.cardId)).toEqual([card.cardId]);
      yield* service.answer(owner, { cardId: card.cardId, decision: "approve" });
      expect(yield* service.confirm(call(fx))).toBe("approved");
      // Once: the same call again, or another one, asks again.
      const again = yield* service.confirm(call(fx)).pipe(Effect.forkChild);
      yield* openCard(service);
      yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
      expect(yield* Fiber.join(again)).toBe("pending_retry");
    }).pipe(Effect.provide(layer)),
);

it.effect("a retry while the card waits joins it; other arguments get their own card", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const first = yield* service.confirm(call(fx)).pipe(Effect.forkChild);
    const card = yield* openCard(service);
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
    expect(yield* Fiber.join(first)).toBe("pending_retry");
    const retry = yield* service.confirm(call(fx)).pipe(Effect.forkChild);
    const other = yield* service.confirm(call(fx, { name: "linear" })).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    expect(yield* service.pending).toHaveLength(2);
    yield* service.answer(owner, { cardId: card.cardId, decision: "approve" });
    expect(yield* Fiber.join(retry)).toBe("approved");
    yield* Fiber.interrupt(other);
  }).pipe(Effect.provide(layer)),
);

it.effect("only the owner answers: a collaborator's session is refused", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const waiting = yield* service.confirm(call(claude)).pipe(Effect.forkChild);
    const card = yield* openCard(service);
    const refused = yield* service
      .answer(collaborator, { cardId: card.cardId, decision: "approve" })
      .pipe(Effect.flip);
    expect(refused.reason).toBe("not_owner");
    expect((yield* service.pending).map((open) => open.cardId)).toEqual([card.cardId]);
    yield* service.answer(owner, { cardId: card.cardId, decision: "deny" });
    expect(yield* Fiber.join(waiting)).toBe("denied");
    const gone = yield* service
      .answer(owner, { cardId: card.cardId, decision: "approve" })
      .pipe(Effect.flip);
    expect(gone.reason).toBe("not_found");
  }).pipe(Effect.provide(layer)),
);

it.effect("a run stopped while it waits takes its card with it", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const waits = yield* service.waits.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
    yield* Effect.yieldNow;
    const waiting = yield* service
      .confirm({ ...call(claude), caller: { ...call(claude).caller, deliveryId: "delivery-1" } })
      .pipe(Effect.forkChild);
    yield* openCard(service);
    yield* Fiber.interrupt(waiting);
    expect(yield* service.pending).toEqual([]);
    // A group bot's queue hears it open and close.
    expect((yield* Fiber.join(waits)).map((wait) => wait.pending)).toEqual([true, false]);
  }).pipe(Effect.provide(layer)),
);

it.effect("an expired card closes once and tells the queue why", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const waits = yield* service.waits.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
    yield* Effect.yieldNow;
    const waiting = yield* service
      .confirm({ ...call(claude), caller: { ...call(claude).caller, deliveryId: "delivery-1" } })
      .pipe(Effect.forkChild);
    yield* openCard(service);
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_EXPIRY_MS);
    // The expiry settles from its own fiber: it must not interrupt itself half way.
    expect(yield* Fiber.join(waiting)).toBe("denied");
    expect((yield* Fiber.join(waits)).map((wait) => [wait.pending, wait.reason])).toEqual([
      [true, undefined],
      [false, "expired"],
    ]);
    expect(yield* service.pending).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("an answer that lands as the short wait runs out is that call's", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    // The owner's answer and the timeout in the same instant, the answer's timer first.
    const answering = yield* Effect.sleep(FWAI_CONFIRM_CARD_SHORT_WAIT_MS).pipe(
      Effect.andThen(service.pending),
      Effect.flatMap((open) =>
        service.answer(owner, { cardId: open[0]!.cardId, decision: "approve" }),
      ),
      Effect.forkChild,
    );
    const waiting = yield* service.confirm(call(fx)).pipe(Effect.forkChild);
    yield* openCard(service);
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
    yield* Fiber.join(answering);
    expect(yield* Fiber.join(waiting)).toBe("approved");
    // Nothing is kept for a retry: it was used by the call itself.
    const again = yield* service.confirm(call(fx)).pipe(Effect.forkChild);
    yield* openCard(service);
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
    expect(yield* Fiber.join(again)).toBe("pending_retry");
  }).pipe(Effect.provide(layer)),
);

it.effect("a pre-approval never crosses deliveries or accounts", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const as = (deliveryId?: string, accountId?: string) => ({
      ...call(fx),
      caller: { ...call(fx).caller, deliveryId, accountId },
    });
    const first = yield* service.confirm(as("delivery-1", "alice")).pipe(Effect.forkChild);
    const card = yield* openCard(service);
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
    expect(yield* Fiber.join(first)).toBe("pending_retry");
    yield* service.answer(owner, { cardId: card.cardId, decision: "approve" });
    // Another delivery, another account, or the owner's own run: each asks for itself.
    for (const other of [as("delivery-2", "alice"), as("delivery-1", "bob"), as()]) {
      const asking = yield* service.confirm(other).pipe(Effect.forkChild);
      yield* openCard(service);
      yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
      expect(yield* Fiber.join(asking)).toBe("pending_retry");
    }
    expect(yield* service.confirm(as("delivery-1", "alice"))).toBe("approved");
  }).pipe(Effect.provide(layer)),
);

it.effect("two identical calls at once get a card each; one answer settles one", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const first = yield* service.confirm(call(claude)).pipe(Effect.forkChild);
    const second = yield* service.confirm(call(claude)).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    const open = yield* service.pending;
    expect(open).toHaveLength(2);
    yield* service.answer(owner, { cardId: open[0]!.cardId, decision: "approve" });
    yield* service.answer(owner, { cardId: open[1]!.cardId, decision: "deny" });
    expect([yield* Fiber.join(first), yield* Fiber.join(second)].toSorted()).toEqual([
      "approved",
      "denied",
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a held approval passes every retry until it is released", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const held = { ...call(claude), hold: true };
    const waiting = yield* service.confirm(held).pipe(Effect.forkChild);
    const card = yield* openCard(service);
    yield* service.answer(owner, { cardId: card.cardId, decision: "approve" });
    expect(yield* Fiber.join(waiting)).toBe("approved");
    expect(yield* service.confirm(held)).toBe("approved");
    expect(yield* service.confirm(held)).toBe("approved");
    yield* service.release(held);
    const asking = yield* service.confirm(held).pipe(Effect.forkChild);
    yield* openCard(service);
    yield* Fiber.interrupt(asking);
  }).pipe(Effect.provide(layer)),
);

it.effect("a delivery's or a thread's cards are withdrawn together", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const ofDelivery = yield* service
      .confirm({ ...call(fx), caller: { ...call(fx).caller, deliveryId: "delivery-1" } })
      .pipe(Effect.forkChild);
    yield* openCard(service);
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
    // The call ended with a retry; the card stays until its delivery goes.
    expect(yield* Fiber.join(ofDelivery)).toBe("pending_retry");
    expect(yield* service.pending).toHaveLength(1);
    yield* service.withdrawByDelivery("delivery-1");
    expect(yield* service.pending).toEqual([]);
    const ofThread = yield* service.confirm(call(claude)).pipe(Effect.forkChild);
    yield* openCard(service);
    yield* service.withdrawByThread(threadId);
    expect(yield* Fiber.join(ofThread)).toBe("denied");
  }).pipe(Effect.provide(layer)),
);

it.effect("withdrawing a delivery's or a thread's cards drops the answers kept for a retry", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const keptAnswer = Effect.fn(function* (input: ReturnType<typeof call>) {
      const asking = yield* service.confirm(input).pipe(Effect.forkChild);
      const card = yield* openCard(service);
      yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
      expect(yield* Fiber.join(asking)).toBe("pending_retry");
      yield* service.answer(owner, { cardId: card.cardId, decision: "approve" });
    });
    const asksAgain = Effect.fn(function* (input: ReturnType<typeof call>) {
      const asking = yield* service.confirm(input).pipe(Effect.forkChild);
      yield* openCard(service);
      yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
      expect(yield* Fiber.join(asking)).toBe("pending_retry");
      yield* service.withdrawByThread(threadId);
    });
    const ofDelivery = { ...call(fx), caller: { ...call(fx).caller, deliveryId: "delivery-1" } };
    yield* keptAnswer(ofDelivery);
    yield* service.withdrawByDelivery("delivery-1");
    yield* asksAgain(ofDelivery);
    yield* keptAnswer(call(fx));
    yield* service.withdrawByThread(threadId);
    yield* asksAgain(call(fx));
  }).pipe(Effect.provide(layer)),
);

it.effect("a standing card outlives its hour, and goes only once its answer is saved", () =>
  Effect.gen(function* () {
    const service = yield* FwaiConfirmCards.FwaiConfirmCards;
    const answers: Array<string> = [];
    let saves = false;
    let withdrawn = 0;
    const input = {
      ...call(claude),
      caller: { threadId, agentWorkRequest: true },
      onAnswer: (decision: string) =>
        Effect.sync(() => {
          answers.push(decision);
          return saves;
        }),
      onWithdraw: Effect.sync(() => {
        withdrawn += 1;
      }),
    };
    const cardId = yield* service.openStanding(input);
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_EXPIRY_MS * 48);
    const [card] = yield* service.pending;
    expect(card).toMatchObject({ cardId, agentWorkRequest: true });
    // A call with the same arguments waits on a card of its own.
    const waiting = yield* service.confirm(call(claude)).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    expect(yield* service.pending).toHaveLength(2);
    yield* Fiber.interrupt(waiting);

    const failed = yield* service.answer(owner, { cardId, decision: "approve" }).pipe(Effect.flip);
    expect(failed.reason).toBe("not_saved");
    expect(yield* service.pending).toHaveLength(1);
    expect(
      (yield* service.answer(collaborator, { cardId, decision: "deny" }).pipe(Effect.flip)).reason,
    ).toBe("not_owner");
    saves = true;
    yield* service.answer(owner, { cardId, decision: "deny" });
    expect(yield* service.pending).toEqual([]);
    expect(answers).toEqual(["approved", "denied"]);
    expect(withdrawn).toBe(0);

    yield* service.openStanding(input);
    yield* service.withdrawByThread(threadId);
    yield* Effect.repeat(Effect.yieldNow, { times: 5 });
    expect(withdrawn).toBe(1);
  }).pipe(Effect.provide(layer)),
);
