import { type FwaiSyncHeldBinding, syncHoldNotificationId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

/** Notified holds remembered, so a backend restart that reports a hold again stays quiet. */
const NOTIFIED_LIMIT = 200;

/**
 * Bindings each backend reports as waiting for the user. Every report replaces that backend's
 * list; a hold not notified before comes back as fresh, once.
 */
export class SyncHoldReports {
  private readonly bySource = new Map<string, ReadonlyArray<FwaiSyncHeldBinding>>();
  private readonly notified = new Set<string>();

  report(
    sourceId: string,
    holds: ReadonlyArray<FwaiSyncHeldBinding>,
  ): { readonly changed: boolean; readonly fresh: ReadonlyArray<FwaiSyncHeldBinding> } {
    const before = JSON.stringify(this.current());
    if (holds.length === 0) this.bySource.delete(sourceId);
    else this.bySource.set(sourceId, holds);
    const fresh = holds.filter((hold) => !this.notified.has(syncHoldNotificationId(hold)));
    for (const hold of fresh) this.notified.add(syncHoldNotificationId(hold));
    for (const key of this.notified) {
      if (this.notified.size <= NOTIFIED_LIMIT) break;
      this.notified.delete(key);
    }
    return { changed: JSON.stringify(this.current()) !== before, fresh };
  }

  current(): ReadonlyArray<FwaiSyncHeldBinding> {
    const byBinding = new Map<string, FwaiSyncHeldBinding>();
    for (const holds of this.bySource.values()) {
      for (const hold of holds) byBinding.set(hold.bindingId, hold);
    }
    return [...byBinding.values()];
  }
}

type HoldsListener = (fresh: ReadonlyArray<FwaiSyncHeldBinding>) => void;

const reports = new SyncHoldReports();
const listeners = new Set<HoldsListener>();

/** Fed by the backends' control channel (`fwaiSyncHolds`) and by sync in the main process. */
export const fwaiSyncHoldsReported = (
  sourceId: string,
  holds: ReadonlyArray<FwaiSyncHeldBinding>,
): Effect.Effect<void> =>
  Effect.sync(() => {
    const { changed, fresh } = reports.report(sourceId, holds);
    if (!changed && fresh.length === 0) return;
    for (const listener of listeners) listener(fresh);
  });

export const currentSyncHolds = (): ReadonlyArray<FwaiSyncHeldBinding> => reports.current();

/** Called on every change of the held set, with the holds not notified before. */
export const onSyncHoldsChanged = (listener: HoldsListener): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
