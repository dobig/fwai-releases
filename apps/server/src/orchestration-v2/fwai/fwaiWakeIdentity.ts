import type { OrchestrationV2Run, ThreadId } from "@t3tools/contracts";

// fwai: a provider's own wake-up (its background work finished) names no run it comes of. In a
// group request's side chat, which later requests share, the chat bot service says which request
// the work is still running for, so the wake is that request's turn and answers its group.

/** The open group request whose background work a wake in `threadId` is for, if any. */
export type WakeDeliveryResolver = (threadId: ThreadId) => string | undefined;

let resolver: WakeDeliveryResolver | undefined;

/** Set while the chat bot service runs; the returned function takes it away again. */
export const registerWakeDeliveryResolver = (next: WakeDeliveryResolver) => {
  resolver = next;
  return () => {
    if (resolver === next) resolver = undefined;
  };
};

/**
 * Who a wake in `threadId` acts as when a group request's background work is running there: the
 * request's latest run, its delivery included. Undefined for any other thread.
 */
export const wakeDeliveryFields = (threadId: ThreadId, runs: ReadonlyArray<OrchestrationV2Run>) => {
  const deliveryId = resolver?.(threadId);
  if (deliveryId === undefined) return undefined;
  const run = runs
    .filter((candidate) => candidate.botDeliveryId === deliveryId)
    .reduce<OrchestrationV2Run | undefined>(
      (latest, candidate) =>
        latest === undefined || candidate.ordinal > latest.ordinal ? candidate : latest,
      undefined,
    );
  if (run === undefined) return undefined;
  return {
    ...(run.actingAccountId === undefined ? {} : { actingAccountId: run.actingAccountId }),
    ...(run.runtimeModeCeiling === undefined ? {} : { runtimeModeCeiling: run.runtimeModeCeiling }),
    originBotDeliveryId: run.originBotDeliveryId ?? deliveryId,
    botDeliveryId: deliveryId,
    ...(run.unattended === true ? { unattended: true as const } : {}),
  };
};
