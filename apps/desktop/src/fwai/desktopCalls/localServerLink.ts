// fwai: one local server's desktop calls link, kept up while the app runs.
import type { FwaiDesktopCall } from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";

import { makeComponentLogger } from "../../app/DesktopObservability.ts";
import {
  type DesktopCallOutcome,
  type DesktopCallsClient,
  serveDesktopCalls,
} from "./serveDesktopCalls.ts";

const { logInfo, logWarning } = makeComponentLogger("fwai-desktop-calls");

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** A link that lasted this long was working: the next drop retries from the first delay. */
const HEALTHY_LINK_MS = 60_000;

/** Where one link goes and the session it uses. */
export interface LinkEndpoint {
  readonly httpBaseUrl: string;
  readonly accessToken: string;
}

/** An open link: the server's desktop calls methods and the socket's end. */
export interface OpenedLink<E> {
  readonly calls: DesktopCallsClient<E>;
  readonly closed: Effect.Effect<void>;
}

export interface LocalServer<E, R> {
  /** Names the server in logs; also its key among the servers the app serves. */
  readonly key: string;
  /** Returns once the server can be dialled. A stopped bundled backend waits until it runs. */
  readonly available: Effect.Effect<void, never, R>;
  /**
   * A session for one link. It is minted afresh every time, so a revoked or expired session is
   * never dialled twice and the next link recovers on its own.
   */
  readonly authorize: Effect.Effect<LinkEndpoint, E, R>;
  /** Whether a link's failure means the server turned this desktop away; serving then stops. */
  readonly refused: (cause: Cause.Cause<unknown>) => boolean;
}

export interface ServeLocalServerOptions<E, R, EC, EL, RC, EH, RH> {
  readonly server: LocalServer<E, R>;
  readonly connect: (endpoint: LinkEndpoint) => Effect.Effect<OpenedLink<EL>, EC, RC | Scope.Scope>;
  readonly handle: (call: FwaiDesktopCall) => Effect.Effect<DesktopCallOutcome, EH, RH>;
  /**
   * The app's lifetime. Each link has a scope of its own that closes when the link drops, and a
   * call that restarts the server drops it, so what such a call does after answering runs here.
   */
  readonly followUps: Scope.Scope;
}

/** One link: serves desktop calls until the server goes away or closes the socket. */
const serveOnce = Effect.fn("desktop.fwai.serveOnce")(function* <E, R, EC, EL, RC, EH, RH>(
  options: ServeLocalServerOptions<E, R, EC, EL, RC, EH, RH>,
) {
  const endpoint = yield* options.server.authorize;
  const link = yield* options.connect(endpoint);
  yield* logInfo("serving desktop calls", { server: options.server.key });
  yield* serveDesktopCalls(link.calls, options.handle, options.followUps).pipe(
    Effect.raceFirst(link.closed),
  );
});

/**
 * Keeps the server's link up: after a drop it waits for the server to be available again, with a
 * growing delay only while linking keeps failing, and stops when the server refuses this desktop.
 */
export const serveLocalServer = Effect.fn("desktop.fwai.serveLocalServer")(function* <
  E,
  R,
  EC,
  EL,
  RC,
  EH,
  RH,
>(options: ServeLocalServerOptions<E, R, EC, EL, RC, EH, RH>) {
  let failures = 0;
  while (true) {
    yield* options.server.available;
    const started = yield* Clock.currentTimeMillis;
    const exit = yield* Effect.exit(Effect.scoped(serveOnce(options)));
    if (exit._tag === "Failure") {
      if (options.server.refused(exit.cause)) {
        yield* logWarning("the server refused desktop calls from this app", {
          server: options.server.key,
          cause: exit.cause,
        });
        return;
      }
      // Once per run of failures, so a server that stays down does not fill the log.
      if (failures === 0) {
        yield* logWarning("desktop calls link ended", {
          server: options.server.key,
          cause: exit.cause,
        });
      }
    }
    const lasted = (yield* Clock.currentTimeMillis) - started;
    failures = lasted >= HEALTHY_LINK_MS ? 0 : failures + 1;
    yield* Effect.sleep(
      Duration.millis(Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1), MAX_RETRY_MS)),
    );
  }
});

/** Returns once `instance` is ready; while it is stopped, waits for it to start again. */
export const waitUntilReady = (
  instance: Pick<DesktopBackendPool.DesktopBackendInstance, "waitForReady" | "fwaiReadyChanges">,
) =>
  instance.fwaiReadyChanges === undefined
    ? Effect.flatMap(instance.waitForReady(Duration.infinity), (ready) =>
        ready ? Effect.void : Effect.never,
      )
    : instance.fwaiReadyChanges.pipe(
        Stream.filter((ready) => ready),
        Stream.runHead,
        Effect.asVoid,
      );
