import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export class FwaiTray extends Context.Service<
  FwaiTray,
  {
    /** After the last window closed: true to keep running, false to quit as upstream does. */
    readonly keepRunningAfterLastWindow: Effect.Effect<boolean>;
    /** Shows the main window, creating it when none is open; a no-op on macOS. */
    readonly reopen: Effect.Effect<void>;
    /** Removes the icon; every way out of the process calls this so none is left behind. */
    readonly destroy: Effect.Effect<void>;
  }
>()("@t3tools/desktop/fwai/tray/FwaiTrayService/FwaiTray") {}

// Read optionally so upstream's lifecycle and its tests keep their service requirements.
const withTray = <A>(use: (tray: FwaiTray["Service"]) => Effect.Effect<A>, otherwise: A) =>
  Effect.serviceOption(FwaiTray).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.succeed(otherwise), onSome: use })),
  );

/** Hook for `window-all-closed` on Windows and Linux. */
export const fwaiKeepRunningAfterLastWindow = withTray(
  (tray) => tray.keepRunningAfterLastWindow,
  false,
);
/** Hook for exits that skip `before-quit` (relaunch). */
export const fwaiDestroyTray = withTray((tray) => tray.destroy, undefined);
/** Hook for a second launch while no window is open. */
export const fwaiReopenMainWindow = withTray((tray) => tray.reopen, undefined);
