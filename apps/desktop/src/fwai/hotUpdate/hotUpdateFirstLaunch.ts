import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { PrimaryBackendStartup } from "../../app/DesktopState.ts";

/** After the server is ready, how long the window has to report that the web client started. */
export const UI_CONFIRM_TIMEOUT = Duration.seconds(60);

export type FirstLaunchOutcome =
  | { readonly _tag: "Confirmed" }
  | { readonly _tag: "Failed"; readonly reason: string };

/**
 * How the first launch of a hot update ends: confirmed once its server is ready and (unless the
 * window shows another frontend) its web client reports that it started; failed when the server
 * keeps failing, the window fails to load or crashes, or the client never reports in. `needsUi`
 * is asked after the server is ready and again when the client is late (the frontend loads late).
 */
export const watchFirstLaunch = Effect.fn("desktop.fwaiHotUpdate.watchFirstLaunch")(
  function* (input: {
    readonly serverStartup: Stream.Stream<PrimaryBackendStartup>;
    readonly uiLoaded: Deferred.Deferred<void>;
    readonly windowFailure: Deferred.Deferred<string>;
    readonly needsUi: Effect.Effect<boolean>;
    readonly uiTimeout?: Duration.Duration;
  }) {
    const serverReady = yield* Deferred.make<void>();
    const serverFailed = yield* Deferred.make<string>();
    yield* input.serverStartup.pipe(
      Stream.runForEach((startup) =>
        startup._tag === "Ready"
          ? Deferred.succeed(serverReady, undefined)
          : startup._tag === "Failing"
            ? Deferred.succeed(serverFailed, `the local server did not start: ${startup.reason}`)
            : Effect.void,
      ),
      Effect.forkScoped,
    );
    const failed = (reason: string): FirstLaunchOutcome => ({ _tag: "Failed", reason });
    const confirmed = Effect.gen(function* () {
      yield* Deferred.await(serverReady);
      if (!(yield* input.needsUi)) return { _tag: "Confirmed" } satisfies FirstLaunchOutcome;
      const loaded = yield* Deferred.await(input.uiLoaded).pipe(
        Effect.timeoutOption(input.uiTimeout ?? UI_CONFIRM_TIMEOUT),
      );
      return Option.isSome(loaded) || !(yield* input.needsUi)
        ? ({ _tag: "Confirmed" } satisfies FirstLaunchOutcome)
        : failed("the web client did not start");
    });
    return yield* Effect.raceAll([
      confirmed,
      Deferred.await(serverFailed).pipe(Effect.map(failed)),
      Deferred.await(input.windowFailure).pipe(Effect.map(failed)),
    ]);
  },
);
