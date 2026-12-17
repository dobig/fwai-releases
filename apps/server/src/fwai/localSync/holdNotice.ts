import {
  type FwaiLocalSyncUpdate,
  type FwaiSyncBindingView,
  type FwaiSyncHeldBinding,
  heldSyncBindings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DesktopTelemetryReceiver from "../../resourceTelemetry/DesktopTelemetryReceiver.ts";

/** Folds the sync update stream into the held bindings, emitting only when they change. */
export const heldBindingChanges = (
  updates: Stream.Stream<FwaiLocalSyncUpdate>,
): Stream.Stream<ReadonlyArray<FwaiSyncHeldBinding>> => {
  const views = new Map<string, FwaiSyncBindingView>();
  return updates.pipe(
    Stream.map((update) => {
      if (update.type === "snapshot") {
        views.clear();
        for (const view of update.snapshot.bindings) views.set(view.binding.id, view);
      } else if (update.type === "status") {
        const view = views.get(update.status.bindingId);
        if (view !== undefined) views.set(view.binding.id, { ...view, status: update.status });
      }
      return heldSyncBindings(views.values());
    }),
    Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
  );
};

/**
 * Tells the desktop app hosting this server which bindings wait for the user, so it can notify
 * and offer them in its tray while every window is closed. The first report clears what a
 * previous server run left.
 */
export const reportHoldsToDesktop = Effect.fn("FwaiLocalSync.reportHoldsToDesktop")(function* (
  updates: Stream.Stream<FwaiLocalSyncUpdate>,
) {
  const receiver = yield* Effect.serviceOption(DesktopTelemetryReceiver.DesktopTelemetryReceiver);
  const send = Option.isSome(receiver) ? receiver.value.fwaiSyncHolds : undefined;
  if (send === undefined) return;
  yield* heldBindingChanges(updates).pipe(
    Stream.runForEach((holds) =>
      send({ version: 1, type: "fwaiSyncHolds", holds: [...holds] }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not tell the desktop about held sync", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );
});
