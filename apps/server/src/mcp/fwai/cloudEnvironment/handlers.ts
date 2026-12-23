import {
  type FwaiClientCloudEnvironmentOperation,
  type FwaiCloudEnvironmentToolResult,
  FwaiEnvironmentToolError,
  type FwaiLocalExecutionId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as FwaiLocalDevice from "../../../fwai/localDevice/FwaiLocalDevice.ts";
import * as LocalExecHub from "../../../fwai/localExec/LocalExecHub.ts";
import * as LocalExecService from "../../../fwai/localExec/LocalExecService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import {
  FWAI_CLOUD_ENVIRONMENT_TOOL,
  FWAI_LOCAL_DEVICE_SETTINGS_TOOL,
  FWAI_LOCAL_DEVICE_TOOL,
  FwaiCloudEnvironmentToolkit,
} from "./tools.ts";

// The client answers within its own wait (about 20 s); this leaves room for the round trip.
const SWITCH_TIMEOUT = Duration.seconds(45);

const invalid = (message: string) =>
  new FwaiEnvironmentToolError({ code: "invalid_request", message });

const needsExecution = (executionId: FwaiLocalExecutionId | undefined) =>
  executionId === undefined
    ? Effect.fail(invalid("Give `executionId`."))
    : Effect.succeed(executionId);

/**
 * Reads or flips the switch in the client whose message started the run, as its Settings does.
 * Asked from the cloud environment itself, a stop would end this call: the client answers first.
 */
const askClient = Effect.fn("fwai.mcp.cloudEnvironmentAskClient")(function* (
  operation: FwaiClientCloudEnvironmentOperation,
) {
  const cloud = yield* LocalExecService.isCloudEnvironment.pipe(Effect.orElseSucceed(() => false));
  const result = yield* requestOriginClient(
    {
      action: "cloud_environment",
      operation,
      ...(cloud && (operation === "turn_off" || operation === "retry")
        ? { stopsThisEnvironment: true }
        : {}),
    },
    { timeout: SWITCH_TIMEOUT },
  );
  if (result.action !== "cloud_environment") {
    return yield* invalid("The client answered another action.");
  }
  const answer: FwaiCloudEnvironmentToolResult = {
    action: operation,
    state: result.state,
    settled: result.settled,
  };
  return answer;
});

export const layer = McpToolAccess.toLayer(FwaiCloudEnvironmentToolkit, {
  [FWAI_CLOUD_ENVIRONMENT_TOOL]: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) => askClient(input.action)),
    McpToolAccess.writesEnvironment((input) => askClient(input.action)),
  ),
  [FWAI_LOCAL_DEVICE_TOOL]: McpToolAccess.either(
    (input) => input.action !== "approve" && input.action !== "deny" && input.action !== "abort",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const service = yield* LocalExecService.LocalExecService;
        switch (input.action) {
          case "computers": {
            // As clients read it: only a cloud environment's turns run commands on these.
            const cloud = yield* LocalExecService.isCloudEnvironment.pipe(Effect.orDie);
            return { computers: { ...(yield* (yield* LocalExecHub.LocalExecHub).devices), cloud } };
          }
          case "cards": {
            const threadId =
              input.threadId ?? (yield* McpInvocationContext.McpInvocationContext).thread?.threadId;
            if (threadId === undefined) return yield* invalid("Give `threadId`.");
            return { cards: yield* service.listCards(threadId) };
          }
          case "pending":
            return { cards: yield* service.pendingApprovals };
          default: {
            const executionId = yield* needsExecution(input.executionId);
            return {
              log: yield* service.readLog({
                executionId,
                ...(input.offset === undefined ? {} : { offset: input.offset }),
                ...(input.limitBytes === undefined ? {} : { limitBytes: input.limitBytes }),
              }),
            };
          }
        }
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const service = yield* LocalExecService.LocalExecService;
        const executionId = yield* needsExecution(input.executionId);
        const card =
          input.action === "abort"
            ? yield* service.abort({ executionId })
            : yield* service.decide({
                executionId,
                decision: input.action === "deny" ? "deny" : "approve",
              });
        return { card };
      }),
    ),
  ),
  [FWAI_LOCAL_DEVICE_SETTINGS_TOOL]: McpToolAccess.either(
    (input) => input.action !== "set_enabled",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const device = yield* FwaiLocalDevice.FwaiLocalDevice;
        if (input.action === "audit") {
          return {
            audit: yield* device.auditList({
              ...(input.limit === undefined ? {} : { limit: input.limit }),
              ...(input.before === undefined ? {} : { before: input.before }),
            }),
          };
        }
        return { device: yield* device.state };
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        if (input.enabled === undefined) return yield* invalid("`set_enabled` needs `enabled`.");
        return {
          device: yield* (yield* FwaiLocalDevice.FwaiLocalDevice).setEnabled(input.enabled),
        };
      }),
    ),
  ),
});
