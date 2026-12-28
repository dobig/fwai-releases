// fwai: borrowing the client whose message started the calling run, for tools that need what only
// a client has (the person's account, the device). Never another client (but a chat send's
// same-account stand-in), never for a run the owner's own message (or its background work waking
// the agent) did not start.
import {
  type FwaiClientAction,
  FwaiClientActionError,
  type FwaiClientActionSurface,
} from "@t3tools/contracts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const requestOriginClient = Effect.fn("fwai.mcp.requestOriginClient")(function* (
  action: FwaiClientAction,
  options?: {
    readonly surfaces?: ReadonlyArray<FwaiClientActionSurface>;
    readonly timeout?: Duration.Duration;
    /** With that client gone, the newest one signed in to the same account. */
    readonly sameAccountStandIn?: boolean;
  },
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const run = scope.fwaiRun;
  if (run?.originBotDeliveryId !== undefined || run?.actingAccountId !== undefined) {
    return yield* new FwaiClientActionError({
      code: "not_owner_run",
      message: "Only the owner's own messages can use their client; this run is not one.",
    });
  }
  const sessionId = run?.originClientSessionId;
  if (sessionId === undefined) {
    return yield* new FwaiClientActionError({
      code: "no_origin_client",
      message:
        "This run was not started by a message from a client (for example a scheduled task or webhook), so there is no client to use.",
    });
  }
  const actions = yield* FwaiClientActions.FwaiClientActions;
  return yield* actions.request(
    {
      sessionId,
      threadId: scope.thread?.threadId,
      surfaces: options?.surfaces,
      timeout: options?.timeout,
      sameAccountStandIn: options?.sameAccountStandIn,
    },
    action,
  );
});
