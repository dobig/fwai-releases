import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt } from "../baseSchemas.ts";
import { FwaiSyncBindingId, type FwaiSyncBindingView } from "./sync.ts";

/** A binding whose sync waits for the user: a held batch of mass deletions. */
export const FwaiSyncHeldBinding = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  /** The local folder's name. */
  name: Schema.String,
  deletions: NonNegativeInt,
  /** When the batch was held; a new batch on the same binding is a new hold. */
  since: IsoDateTime,
});
export type FwaiSyncHeldBinding = typeof FwaiSyncHeldBinding.Type;

/** The last segment of a local folder path, on any platform. */
export const syncFolderName = (localPath: string): string => {
  const parts = localPath.split(/[\\/]+/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? localPath;
};

/** Bindings whose sync waits for the user; git holds end on their own and are left out. */
export const heldSyncBindings = (
  views: Iterable<FwaiSyncBindingView>,
): ReadonlyArray<FwaiSyncHeldBinding> =>
  [...views].flatMap(({ binding, status }) =>
    status.hold?.reason === "deletions"
      ? [
          {
            bindingId: binding.id,
            name: syncFolderName(binding.localPath),
            deletions: status.hold.pending.deletions,
            since: status.hold.pending.since,
          },
        ]
      : [],
  );

/**
 * The local server tells the desktop main process every binding that waits for the user, whole,
 * each time the set changes, so the app can notify while every window is closed.
 */
export const FwaiDesktopSyncHolds = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("fwaiSyncHolds"),
  holds: Schema.Array(FwaiSyncHeldBinding),
});
export type FwaiDesktopSyncHolds = typeof FwaiDesktopSyncHolds.Type;

/** Spread into upstream's `DesktopTelemetryControlMessage`. */
export const FwaiDesktopTelemetryControlMessages = [FwaiDesktopSyncHolds] as const;

/** The notification center's item for a held binding; a new batch is a new item. */
export const syncHoldNotificationId = (hold: {
  readonly bindingId: string;
  readonly since: string;
}): string => `sync-hold:${hold.bindingId}:${hold.since}`;
