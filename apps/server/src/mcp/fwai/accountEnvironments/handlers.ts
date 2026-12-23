import {
  type FwaiAccountEnvironmentsToolInput,
  type FwaiAccountEnvironmentsToolResult,
  FwaiEnvironmentToolError,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { FWAI_ACCOUNT_ENVIRONMENTS_TOOL, FwaiAccountEnvironmentsToolkit } from "./tools.ts";

// Listing checks every environment's status; linking can install the relay client and start a
// tunnel, each step bounded by the client's own request timeouts.
const LIST_TIMEOUT = Duration.seconds(45);
const CHANGE_TIMEOUT = Duration.minutes(3);

/** Asks the client whose message started the run, with its own account session. */
const viaOriginClient = Effect.fn("fwai.mcp.accountEnvironments")(function* (
  input: FwaiAccountEnvironmentsToolInput,
) {
  if (input.action !== "link" && input.mode !== undefined) {
    return yield* new FwaiEnvironmentToolError({
      code: "invalid_request",
      message: "`mode` is only for `link`.",
    });
  }
  const result = yield* requestOriginClient(
    {
      action: "account_environments",
      operation: input.action,
      ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
      ...(input.mode === undefined ? {} : { mode: input.mode }),
    },
    { timeout: input.action === "list" ? LIST_TIMEOUT : CHANGE_TIMEOUT },
  );
  if (result.action !== "account_environments") {
    return yield* new FwaiEnvironmentToolError({
      code: "unavailable",
      message: "The client answered another action.",
    });
  }
  // The relay cannot tell which environment is this one; the server knows its own id.
  const self = (yield* McpInvocationContext.McpInvocationContext).environmentId;
  const answer: FwaiAccountEnvironmentsToolResult = {
    environments: result.report.environments.map((environment) => ({
      ...environment,
      current: environment.environmentId === self,
    })),
    currentEnvironmentId: self,
    tunnels: result.report.tunnels,
    ...(result.changed === undefined ? {} : { changed: result.changed }),
    ...(result.settled === undefined ? {} : { settled: result.settled }),
  };
  return answer;
});

export const layer = McpToolAccess.toLayer(FwaiAccountEnvironmentsToolkit, {
  // The account's environments, never only this thread's.
  [FWAI_ACCOUNT_ENVIRONMENTS_TOOL]: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads(viaOriginClient),
    McpToolAccess.writesEnvironment(viaOriginClient),
  ),
});
