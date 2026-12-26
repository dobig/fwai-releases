import type { DesktopUpdateState } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** DesktopUpdates' own schedule, which hot updates take over where the full updater is off. */
export const STARTUP_DELAY = Duration.seconds(15);
export const POLL_INTERVAL = Duration.hours(1);

/**
 * The full updater checks but may only offer what it finds (an unpacked AppImage): its state is
 * enabled whenever it may download, and `disabled` when it does not run at all.
 */
export const fullUpdaterOffersOnly = (state: DesktopUpdateState) =>
  state.status !== "disabled" && !state.enabled;

/**
 * Checks hot updates whenever the full updater starts a check (startup, hourly, after sleep, the
 * user's). Where it does not run (a build without a full update feed, such as staging), this runs
 * its schedule instead, once it has configured itself: there is never more than one schedule.
 */
export const scheduleHotUpdateChecks = Effect.fn("desktop.fwaiHotUpdate.schedule")(
  function* (input: {
    readonly latest: DesktopUpdateState;
    readonly changes: Stream.Stream<DesktopUpdateState>;
    readonly fullState: Effect.Effect<DesktopUpdateState>;
    readonly onResume: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
    readonly check: Effect.Effect<void>;
  }) {
    const configured = yield* Deferred.make<void>();
    let previous = input.latest.status;
    yield* input.changes.pipe(
      Stream.runForEach((state) => {
        const was = previous;
        previous = state.status;
        return Deferred.succeed(configured, undefined).pipe(
          Effect.andThen(
            state.status === "checking" && was !== "checking"
              ? Effect.forkScoped(input.check)
              : Effect.void,
          ),
        );
      }),
      Effect.forkScoped,
    );

    const disabled = Effect.map(input.fullState, (state) => state.status === "disabled");
    const whileDisabled = Effect.flatMap(disabled, (off) => (off ? input.check : Effect.void));
    yield* Effect.gen(function* () {
      yield* Deferred.await(configured);
      yield* Effect.sleep(STARTUP_DELAY);
      if (!(yield* disabled)) return;
      yield* input.check;
      yield* Effect.sleep(POLL_INTERVAL).pipe(
        Effect.andThen(whileDisabled),
        Effect.forever,
        Effect.forkScoped,
      );
      const resumes = yield* Queue.sliding<void>(1);
      yield* input.onResume(() => {
        Queue.offerUnsafe(resumes, undefined);
      });
      return yield* Queue.take(resumes).pipe(
        Effect.andThen(Effect.sleep(STARTUP_DELAY)),
        Effect.andThen(whileDisabled),
        Effect.forever,
      );
    }).pipe(Effect.forkScoped);
  },
);
