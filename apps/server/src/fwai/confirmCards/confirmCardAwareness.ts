// fwai: a thread with a confirm card waiting reads as waiting for approval to upstream's agent
// activity publisher, so the owner's push says so and opens the thread (the permissions design
// §13). A group bot's card is pushed by its delivery's `waiting_for_owner` instead.
import type { OrchestrationV2PendingRuntimeRequestSummary, ThreadId } from "@t3tools/contracts";
import { RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as FwaiConfirmCards from "./FwaiConfirmCards.ts";

interface AwarenessThread {
  readonly id: ThreadId;
  readonly pendingRuntimeRequest: OrchestrationV2PendingRuntimeRequestSummary | null;
  readonly updatedAt: DateTime.Utc;
}

/** An owner's card, not a group bot's: those are pushed by their delivery's `waiting_for_owner`. */
const isOwnerCard = (card: { readonly deliveryId?: string | undefined }) =>
  card.deliveryId === undefined;

export const makeConfirmCardAwareness = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(FwaiConfirmCards.FwaiConfirmCards);
  /** The thread as upstream reads it, its oldest owner card standing in for a pending request. */
  const overlay = Effect.fn("FwaiConfirmCards.awarenessOverlay")(function* <
    T extends AwarenessThread,
  >(thread: T) {
    if (thread.pendingRuntimeRequest !== null || Option.isNone(service)) {
      return thread;
    }
    const card = (yield* service.value.pending).find(
      (candidate) => candidate.threadId === thread.id && isOwnerCard(candidate),
    );
    if (card === undefined) return thread;
    const createdAt = DateTime.makeUnsafe(card.createdAt);
    return {
      ...thread,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(`fwai-confirm:${card.cardId}`),
        kind: "permission",
        createdAt,
        blocking: true,
        userOnly: true,
      },
      // Alerts are keyed by phase and time: a second card is a new wait, so it is pushed again.
      updatedAt: DateTime.max(thread.updatedAt, createdAt),
    };
  });
  /** Re-reads each thread whose cards change. */
  const follow = (enqueue: (threadId: ThreadId) => Effect.Effect<void>) => {
    if (Option.isNone(service)) return Effect.void;
    let before = new Set<ThreadId>();
    return service.value.changes.pipe(
      Stream.runForEach((snapshot) => {
        const now = new Set(snapshot.cards.filter(isOwnerCard).map((card) => card.threadId));
        const touched = new Set([...before, ...now]);
        before = now;
        return Effect.forEach(touched, enqueue, { discard: true });
      }),
    );
  };
  return { overlay, follow };
});

/** Upstream's thread source, each thread read with its waiting owner card. */
export const withConfirmCards = Effect.fn("FwaiConfirmCards.awarenessSource")(function* (
  source: ThreadManagement.ThreadManagementService["Service"],
) {
  const { overlay } = yield* makeConfirmCardAwareness;
  const getAgentAwarenessSnapshot: typeof source.getAgentAwarenessSnapshot = (...args) =>
    source
      .getAgentAwarenessSnapshot(...args)
      .pipe(
        Effect.flatMap((snapshot) =>
          Effect.forEach(snapshot.threads, overlay).pipe(
            Effect.map((threads) => ({ ...snapshot, threads })),
          ),
        ),
      );
  return { ...source, getAgentAwarenessSnapshot };
});
