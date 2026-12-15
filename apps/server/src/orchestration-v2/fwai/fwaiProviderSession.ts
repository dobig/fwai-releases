import type { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "../ProjectionStore.ts";

/**
 * Whether a live session's fwai attestation header needs renewing now. Only an idle session
 * restarts: no turn runs and no background work would be cut off.
 */
interface RenewableSession {
  readonly busyTurns: { readonly size: number };
  readonly runtime: Pick<
    ProviderAdapter.ProviderAdapterSessionRuntime,
    "attestationRenewalDue" | "hasPendingBackgroundWork" | "providerSessionId"
  >;
}

const attestationRenewalDue = Effect.fn("ProviderSessionManager.attestationRenewalDue")(function* (
  entry: RenewableSession,
) {
  const { runtime } = entry;
  if (entry.busyTurns.size > 0 || runtime.attestationRenewalDue === undefined) return false;
  if (!(yield* runtime.attestationRenewalDue.pipe(Effect.orElseSucceed(() => false)))) {
    return false;
  }
  return runtime.hasPendingBackgroundWork === undefined
    ? true
    : !(yield* runtime.hasPendingBackgroundWork.pipe(
        Effect.catchCause(() => Effect.succeed(true)),
      ));
});

/** Releases a live session whose attestation is due, so the caller opens a fresh one. */
export const renew = Effect.fnUntraced(function* <E, R>(
  existing: RenewableSession | undefined,
  releaseEntry: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: "idle_timeout";
    readonly detail: string;
    readonly keepIfBusyOtherThan: {
      readonly providerThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly throughRunOrdinal: number;
    };
  }) => Effect.Effect<unknown, E, R>,
) {
  if (existing === undefined || !(yield* attestationRenewalDue(existing))) return;
  yield* releaseEntry({
    providerSessionId: existing.runtime.providerSessionId,
    reason: "idle_timeout",
    detail: "Provider session restarted to renew its fwai attestation.",
    // No turn is ours: a turn that started since the check keeps the session.
    keepIfBusyOtherThan: { providerThreadIds: [], throughRunOrdinal: -1 },
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.driver-session.attestation-renewal-failed", {
        providerSessionId: existing.runtime.providerSessionId,
        cause,
      }),
    ),
  );
});

/** The thread's quota project for a new provider session, if it has one. */
export const projectFields = (projectionStore: ProjectionStoreV2["Service"], threadId: ThreadId) =>
  projectionStore.getThread(threadId).pipe(
    Effect.map((thread) =>
      thread?.fwaiGatewayProjectId == null
        ? {}
        : { fwaiGatewayProjectId: thread.fwaiGatewayProjectId },
    ),
    Effect.orElseSucceed(() => ({})),
  );
