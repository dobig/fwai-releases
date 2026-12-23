// fwai: the desktop's end of desktop calls: runs each request the server sends down
// `fwai.desktop.serve` and answers it with `fwai.desktop.respond`.
import type {
  FwaiDesktopCall,
  FwaiDesktopCallResult,
  FwaiDesktopRequest,
  FwaiDesktopResponse,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeComponentLogger } from "../../app/DesktopObservability.ts";

const { logInfo } = makeComponentLogger("fwai-desktop-calls");

/**
 * A call's answer. `afterResponding` runs once the answer is sent: an operation that restarts the
 * server (network exposure, the WSL backend) answers first, or its answer would never arrive.
 */
export interface DesktopCallOutcome {
  readonly result: FwaiDesktopCallResult;
  readonly afterResponding?: Effect.Effect<void>;
}

/** The channel's methods on the server, as the desktop's RPC client offers them. */
export interface DesktopCallsClient<E> {
  readonly serve: Stream.Stream<FwaiDesktopRequest, E>;
  readonly respond: (response: FwaiDesktopResponse) => Effect.Effect<void, E>;
}

const failureMessage = <H>(cause: Cause.Cause<H>) => {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message !== "" ? error.message : Cause.pretty(cause);
};

/**
 * Serves requests until the stream ends. Each runs on its own, so a slow call holds up no other,
 * and all of them stop with the stream; an answer that cannot be sent is dropped (the server has
 * failed that call already). `afterResponding` runs in `followUps`, which must outlive the link:
 * restarting the server ends the link, and with it everything in the link's own scope.
 */
export const serveDesktopCalls = Effect.fn("desktop.fwai.serveDesktopCalls")(function* <E, H, R>(
  client: DesktopCallsClient<E>,
  handle: (call: FwaiDesktopCall) => Effect.Effect<DesktopCallOutcome, H, R>,
  followUps: Scope.Scope,
) {
  yield* Effect.scoped(
    Stream.runForEach(client.serve, (request) =>
      logInfo("fwai desktop call", { action: request.call.action, ...request.origin }).pipe(
        Effect.andThen(handle(request.call)),
        Effect.exit,
        Effect.flatMap((exit) => {
          const outcome: FwaiDesktopResponse["outcome"] =
            exit._tag === "Success"
              ? { type: "ok", result: exit.value.result }
              : { type: "error", message: failureMessage(exit.cause) };
          const after = exit._tag === "Success" ? exit.value.afterResponding : undefined;
          return client
            .respond({ requestId: request.requestId, outcome })
            .pipe(
              Effect.ignore,
              Effect.andThen(after === undefined ? Effect.void : Effect.forkIn(after, followUps)),
            );
        }),
        Effect.forkScoped,
      ),
    ),
  );
});
