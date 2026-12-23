// fwai: `t3_thread_list` with `sharedWithMe`: the threads other accounts shared with the user,
// as the relay lists them for the account of the client the run's message came from.
import { OrchestratorMcpFailure, type OrchestratorMcpThreadListResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { withClientActions } from "./clientActionsInContext.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";

export const listSharedWithMe = Effect.fn("fwai.mcp.listSharedWithMe")(function* (_input: unknown) {
  const result = yield* withClientActions(
    requestOriginClient({ action: "relay_sharing", operation: "shared_threads" }),
  ).pipe(
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `${error.code}: ${error.message}`,
        }),
    ),
  );
  if (result.action !== "relay_sharing") {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "The client answered another action.",
    });
  }
  const sharedThreads = result.sharedThreads ?? [];
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return {
    projectId: null,
    currentThreadId: scope.thread?.threadId ?? null,
    threads: [],
    nextCursor: null,
    total: sharedThreads.length,
    sharedThreads,
  } satisfies OrchestratorMcpThreadListResult;
});
