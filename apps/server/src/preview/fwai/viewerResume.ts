import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import type { SessionControl } from "../SessionControl.ts";

/** How long a controlling viewer's control waits for that viewer to reconnect. */
class ViewerResumeGrace extends Context.Reference<number>(
  "t3/preview/ServerBrowser/FwaiViewerResumeGrace",
  { defaultValue: () => 10_000 },
) {}

interface ResumableTab<Cdp> {
  readonly control: SessionControl;
  /** The tab's own CDP session; a viewer's session is detached once its socket closes. */
  readonly cdp: Cdp;
}

interface ResumableViewer {
  readonly id: string;
  requestedSize: unknown;
}

interface Attached<Viewer> {
  readonly key: string;
  readonly viewer: Viewer;
}

interface Reservation {
  readonly key: string;
  /** The tab's control generation right after the disconnect released it. */
  readonly generation: number;
  readonly ended: PromiseWithResolvers<void>;
  expiry: Fiber.Fiber<void> | null;
}

interface TabState<Viewer> {
  /** The attached viewers that may operate, by viewer id. */
  readonly attached: Map<string, Attached<Viewer>>;
  reservation: Reservation | null;
}

const forgetRequestedSize = (viewer: { requestedSize: unknown }) => {
  viewer.requestedSize = null;
};

/**
 * A viewer that loses its connection while it controls a tab gets that control back when it
 * reconnects with the same resume key (session + client resume id) within the grace period.
 * Meanwhile agent actions wait, and any other change of control (another viewer takes it,
 * the tab closes) ends the hold.
 */
export const make = Effect.fn("ServerBrowser.fwaiViewerResume")(function* <
  Viewer extends ResumableViewer,
  Cdp,
>(
  /** Releases what a viewer's connection still holds down in the page; read once in use. */
  releaseViewerInput: () => (viewer: Viewer, cdp: Cdp) => Promise<void>,
) {
  const graceMs = yield* ViewerResumeGrace;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const states = new WeakMap<ResumableTab<Cdp>, TabState<Viewer>>();
  const stateOf = (tab: ResumableTab<Cdp>) => {
    let state = states.get(tab);
    if (!state) {
      state = { attached: new Map(), reservation: null };
      states.set(tab, state);
    }
    return state;
  };

  const endReservation = (state: TabState<Viewer>) => {
    const reservation = state.reservation;
    if (!reservation) return;
    state.reservation = null;
    if (reservation.expiry) runFork(Fiber.interrupt(reservation.expiry));
    reservation.ended.resolve();
  };

  /** The hold, unless control changed hands since the disconnect released it. */
  const currentReservation = (tab: ResumableTab<Cdp>, state: TabState<Viewer>) => {
    const reservation = state.reservation;
    if (reservation && tab.control.generation !== reservation.generation) endReservation(state);
    return state.reservation;
  };

  /** Call whenever the tab's control may have changed. */
  const controlChanged = (tab: ResumableTab<Cdp>) => {
    const state = states.get(tab);
    if (state) currentReservation(tab, state);
  };

  /**
   * Call when a viewer attaches. Succeeds with true when it must not be granted control on
   * connect: it took its own control back, or the tab's control is held for another viewer.
   */
  const attach = (
    tab: ResumableTab<Cdp>,
    viewer: Viewer,
    input: { readonly canOperate: boolean; readonly resumeKey?: string },
  ) =>
    Effect.promise(async () => {
      const state = stateOf(tab);
      const reservation = currentReservation(tab, state);
      const key = input.canOperate ? input.resumeKey : undefined;
      if (key === undefined) return reservation !== null;
      state.attached.set(viewer.id, { key, viewer });
      const owner = tab.control.controller;
      const previous = owner === null ? undefined : state.attached.get(owner);
      if (owner !== null && owner !== viewer.id && previous?.key === key) {
        // Its client already left the previous connection, which may not have closed yet.
        endReservation(state);
        const releasing = tab.control.release(owner, async () => {
          await releaseViewerInput()(previous.viewer, tab.cdp);
          forgetRequestedSize(previous.viewer);
        });
        const taking = tab.control.take(viewer.id);
        await Promise.all([releasing, taking]).catch(() => undefined);
        return true;
      }
      if (reservation?.key !== key) return reservation !== null;
      endReservation(state);
      if (owner === null) await tab.control.take(viewer.id).catch(() => undefined);
      return true;
    });

  /** Call right before a viewer's disconnect releases its control. */
  const detach = (tab: ResumableTab<Cdp>, viewerId: string) => {
    const state = states.get(tab);
    const attached = state?.attached.get(viewerId);
    state?.attached.delete(viewerId);
    if (!state || !attached || tab.control.controller !== viewerId) return;
    endReservation(state);
    const reservation: Reservation = {
      key: attached.key,
      // The disconnect that follows changes the owner once, synchronously.
      generation: tab.control.generation + 1,
      ended: Promise.withResolvers(),
      expiry: null,
    };
    state.reservation = reservation;
    reservation.expiry = runFork(
      Effect.sleep(graceMs).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (state.reservation !== reservation) return;
            reservation.expiry = null;
            endReservation(state);
          }),
        ),
      ),
    );
  };

  /** An agent action waits while a viewer's control is held for it; reads do not. */
  const agentTurn = (tab: ResumableTab<Cdp>, read: boolean, deadlineMs: number) => {
    const state = states.get(tab);
    const reservation = state && currentReservation(tab, state);
    if (read || !reservation) return Promise.resolve();
    return runPromise(
      Effect.promise(() => reservation.ended.promise).pipe(
        Effect.timeoutOption(Math.max(0, deadlineMs - performance.now())),
        Effect.asVoid,
      ),
    );
  };

  return { attach, detach, controlChanged, agentTurn };
});
