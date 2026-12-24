import { expect, it } from "@effect/vitest";
import {
  type OrchestrationV2PendingRuntimeRequestSummary,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiConfirmCards from "./FwaiConfirmCards.ts";
import { makeConfirmCardAwareness } from "./confirmCardAwareness.ts";

const owners = ThreadId.make("thread-owner");
const bots = ThreadId.make("thread-bot");

const confirm = (threadId: ThreadId, deliveryId?: string) =>
  Effect.flatMap(FwaiConfirmCards.FwaiConfirmCards, (cards) =>
    cards.confirm({
      tool: "t3_mcp_server_update",
      args: { name: "github" },
      permissions: [],
      caller: { threadId, deliveryId },
    }),
  );

const thread = (id: ThreadId) => ({
  id,
  pendingRuntimeRequest: null as OrchestrationV2PendingRuntimeRequestSummary | null,
  updatedAt: DateTime.makeUnsafe(0),
});

it.effect("an owner's card reads as a new wait on its thread; a group bot's does not", () =>
  Effect.gen(function* () {
    const awareness = yield* makeConfirmCardAwareness;
    const touched = yield* Queue.unbounded<ThreadId>();
    yield* awareness
      .follow((id) => Queue.offer(touched, id).pipe(Effect.asVoid))
      .pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    yield* TestClock.adjust(5_000);
    const owner = yield* confirm(owners).pipe(Effect.forkChild);
    yield* confirm(bots, "delivery-1").pipe(Effect.forkChild);
    expect(yield* Queue.take(touched)).toBe(owners);
    const read = yield* awareness.overlay(thread(owners));
    expect(read.pendingRuntimeRequest?.id).toMatch(/^fwai-confirm:/);
    // Pushed again for every new card: its time is the card's, not the thread's last change.
    expect(DateTime.toEpochMillis(read.updatedAt)).toBe(5_000);
    // A group bot's card is its delivery's push; its thread reads as it is.
    expect((yield* awareness.overlay(thread(bots))).pendingRuntimeRequest).toBeNull();
    expect(yield* Queue.clear(touched)).not.toContain(bots);
    // A thread with its own runtime request keeps it.
    const own = {
      ...thread(owners),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request-1"),
        kind: "permission" as const,
        createdAt: DateTime.makeUnsafe(0),
        blocking: true,
        userOnly: false,
      },
    };
    expect((yield* awareness.overlay(own)).pendingRuntimeRequest?.id).toBe("request-1");
    yield* Fiber.interrupt(owner);
  }).pipe(Effect.scoped, Effect.provide(FwaiConfirmCards.layer)),
);
