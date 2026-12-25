import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  type AuthAccountPrincipal,
  FWAI_CONFIRM_CARD_WS_METHODS,
  ProviderInstanceId,
  ThreadId,
  ThreadShareId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as FwaiConfirmCards from "./FwaiConfirmCards.ts";

// "Allow for this run": the owner's answer covers the same tool for the rest of that group
// request, whatever its arguments, and nothing else; it ends with the request.

const claude = ProviderInstanceId.make("claude-main");
const threadId = ThreadId.make("thread-side-chat");

const layer = FwaiConfirmCards.layer.pipe(
  Layer.provide(
    Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: () => Effect.succeed({ driverKind: "claudeAgent" } as never),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.die("unused"),
      }),
    ),
  ),
);

const call = (
  tool: string,
  args: Record<string, unknown>,
  deliveryId: string | null = "delivery-1",
) => ({
  tool,
  args,
  permissions: [],
  caller: {
    threadId,
    providerInstanceId: claude,
    ...(deliveryId === null ? {} : { deliveryId }),
  },
});

const owner = {};
const collaborator: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: { id: "org-1", role: "member", projectIds: ["prj-a"] },
  shareIds: [ThreadShareId.make("share:any")],
};

/** Waits until `count` cards are open, then returns them. */
const openCards = Effect.fn(function* (
  service: FwaiConfirmCards.FwaiConfirmCards["Service"],
  count = 1,
) {
  const snapshot = yield* service.changes.pipe(
    Stream.filter((next) => next.cards.length >= count),
    Stream.runHead,
  );
  if (snapshot._tag !== "Some") return yield* Effect.die("no card");
  return snapshot.value.cards;
});

/**
 * Whether the call goes through without a card: it returns first, or a new card opens first
 * (then the call is interrupted, which takes its card back).
 */
const passesUnasked = Effect.fn(function* (
  service: FwaiConfirmCards.FwaiConfirmCards["Service"],
  input: ReturnType<typeof call>,
) {
  const open = (yield* service.pending).length;
  return yield* Effect.raceFirst(
    service.confirm(input).pipe(Effect.map((answer) => answer === "approved")),
    openCards(service, open + 1).pipe(Effect.as(false)),
  );
});

describe("allow for this run", () => {
  it.effect("covers the same tool with other arguments in that request, and nothing else", () =>
    Effect.gen(function* () {
      const service = yield* FwaiConfirmCards.FwaiConfirmCards;
      const first = yield* service
        .confirm(call("secret_list", { query: "github" }))
        .pipe(Effect.forkChild);
      const [card] = yield* openCards(service);
      yield* service.answer(owner, { cardId: card!.cardId, decision: "approve_for_run" });
      expect(yield* Fiber.join(first)).toBe("approved");

      expect(yield* passesUnasked(service, call("secret_list", { query: "npm" }))).toBe(true);
      expect(yield* passesUnasked(service, call("device_open", {}))).toBe(false);
      expect(yield* passesUnasked(service, call("secret_list", {}, "delivery-2"))).toBe(false);

      // Once the request ends, the same tool asks again.
      yield* service.withdrawByDelivery("delivery-1");
      expect(yield* passesUnasked(service, call("secret_list", { query: "npm" }))).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("answers the same tool's other cards in that request too", () =>
    Effect.gen(function* () {
      const service = yield* FwaiConfirmCards.FwaiConfirmCards;
      const one = yield* service.confirm(call("t3_thread_read", { a: 1 })).pipe(Effect.forkChild);
      const two = yield* service.confirm(call("t3_thread_read", { a: 2 })).pipe(Effect.forkChild);
      const other = yield* service.confirm(call("device_open", {})).pipe(Effect.forkChild);
      const cards = yield* openCards(service, 3);
      const read = cards.find((card) => card.tool === "t3_thread_read")!;
      yield* service.answer(owner, { cardId: read.cardId, decision: "approve_for_run" });
      expect(yield* Fiber.join(one)).toBe("approved");
      expect(yield* Fiber.join(two)).toBe("approved");
      expect((yield* service.pending).map((card) => card.tool)).toEqual(["device_open"]);
      const left = (yield* service.pending)[0]!;
      yield* service.answer(owner, { cardId: left.cardId, decision: "deny" });
      expect(yield* Fiber.join(other)).toBe("denied");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is a plain approval on a card of no group request", () =>
    Effect.gen(function* () {
      const service = yield* FwaiConfirmCards.FwaiConfirmCards;
      const first = yield* service
        .confirm(call("t3_mcp_server_update", { name: "a" }, null))
        .pipe(Effect.forkChild);
      const [card] = yield* openCards(service);
      yield* service.answer(owner, { cardId: card!.cardId, decision: "approve_for_run" });
      expect(yield* Fiber.join(first)).toBe("approved");
      expect(yield* passesUnasked(service, call("t3_mcp_server_update", { name: "b" }, null))).toBe(
        false,
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is given by the owner alone: a collaborator's answer is refused", () =>
    Effect.gen(function* () {
      const service = yield* FwaiConfirmCards.FwaiConfirmCards;
      const first = yield* service.confirm(call("secret_list", {})).pipe(Effect.forkChild);
      const [card] = yield* openCards(service);
      const refused = yield* service
        .answer({ principal: collaborator }, { cardId: card!.cardId, decision: "approve_for_run" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("not_owner");
      expect(yield* service.pending).toHaveLength(1);
      yield* service.answer(owner, { cardId: card!.cardId, decision: "deny" });
      expect(yield* Fiber.join(first)).toBe("denied");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("never reaches the service from a collaborator's session", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      const payload = { cardId: "card-1", decision: "approve_for_run" };
      const method = FWAI_CONFIRM_CARD_WS_METHODS.confirmCardsAnswer;
      expect(
        Exit.isFailure(yield* Effect.exit(policy.authorizeCall(collaborator, method, payload))),
      ).toBe(true);
      expect(
        Exit.isSuccess(
          yield* Effect.exit(
            policy.authorizeCall({ accountId: "user-alice", organization: null }, method, payload),
          ),
        ),
      ).toBe(true);
    }).pipe(
      Effect.provide(
        ThreadAccessPolicy.layer.pipe(
          Layer.provide(Layer.merge(ProjectStore.layer, ProjectionStore.layer)),
          Layer.provide(Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layerDigest)),
        ),
      ),
    ),
  );
});
