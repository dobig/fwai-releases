// fwai: the desktop's end of cloud sync's turn barrier. While open it registers the
// desktop's bindings with the environment and answers each flush the environment asks for.
import {
  type EnvironmentId,
  type FwaiSyncBindingRegistration,
  type FwaiSyncFlushReport,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { requestInSession, subscribeDynamicWithSession } from "../rpc/client.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";

export type FwaiSyncFlushAnswer = Omit<FwaiSyncFlushReport, "requestId">;

/** Answers a server without the method (or a refusal) at most this often. */
const RETRY_REFUSED_AFTER = "2 minutes";

export function createFwaiSyncFlushResponder<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
}) {
  /**
   * Keeps the channel open, across reconnects, until the returned function is called. `flush`
   * must not throw; it reports a failure in `error`.
   */
  return (
    environmentId: EnvironmentId,
    bindings: ReadonlyArray<FwaiSyncBindingRegistration>,
    flush: (bindingId: string) => Promise<FwaiSyncFlushAnswer>,
  ): (() => void) => {
    const requests = subscribeDynamicWithSession(
      WS_METHODS.fwaiSyncServe,
      () => Effect.succeed({ bindings }),
      {
        onDefect: (cause) => Effect.logWarning("cloud sync channel failed", { cause }),
        onExpectedFailure: (cause) => Effect.logInfo("cloud sync channel refused", { cause }),
        retryExpectedFailureAfter: RETRY_REFUSED_AFTER,
      },
    ).pipe(
      Stream.mapEffect(
        ([session, request]) =>
          Effect.promise(() => flush(request.bindingId)).pipe(
            Effect.flatMap((answer) =>
              requestInSession(session, WS_METHODS.fwaiSyncReportFlush, {
                requestId: request.requestId,
                ...answer,
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("cloud sync flush report failed", { cause }),
            ),
          ),
        // Flushes of different bindings, or two turns at once, run side by side.
        { concurrency: 8 },
      ),
    );
    const atom = input.runtime
      .atom(Stream.runDrain(followStreamInEnvironment(environmentId, requests)))
      .pipe(Atom.withLabel(`fwai-sync-flush-responder:${environmentId}`));
    return input.registry.mount(atom);
  };
}
