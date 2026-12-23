import { FwaiClientActionError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";

/**
 * Upstream toolkits' tools (`t3_thread_list`, the thread toolkit) read the client action channel
 * from the server's context, as `schedule_task` reads its scheduler, so their declared
 * dependencies and every harness that builds them stay upstream's.
 */
export const withClientActions = Effect.fn("fwai.mcp.withClientActions")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const actions = yield* Effect.serviceOption(FwaiClientActions.FwaiClientActions);
  if (Option.isNone(actions)) {
    return yield* new FwaiClientActionError({
      code: "client_not_connected",
      message: "No client can be asked on this server.",
    });
  }
  return yield* effect.pipe(
    Effect.provideService(FwaiClientActions.FwaiClientActions, actions.value),
  );
});
