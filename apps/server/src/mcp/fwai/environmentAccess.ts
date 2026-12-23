// fwai: the caller checks fwai's environment-wide tools (settings, shortcuts) share.
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Environment from "../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { readCaller } from "../threadAccess.ts";

/** This environment's settings, for a caller whose credential belongs here. */
export const environmentAccess = Effect.gen(function* () {
  const context = yield* readCaller();
  const descriptor = yield* (yield* Environment.ServerEnvironment).getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  }
});

/** Runs a write under the calling thread's lock, as the other environment tools do. */
export const underThreadLock = Effect.fn("FwaiEnvironmentAccess.underThreadLock")(function* <
  A,
  E,
  R,
>(effect: Effect.Effect<A, E, R>) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  return yield* scope.thread === undefined
    ? effect
    : executor.withLock(scope.thread.threadId, effect);
});
