import {
  type FwaiGatewayQuota,
  type FwaiGatewayToolInput,
  type OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FwaiGatewayAccount from "../../../fwaiGateway/FwaiGatewayAccount.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import type { Caller } from "../../threadAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { failed, invalid } from "../secretInput.ts";
import { GatewayToolkit } from "./tools.ts";

const READ_ACTIONS: ReadonlySet<FwaiGatewayToolInput["action"]> = new Set([
  "status",
  "quota",
  "colleagues",
]);

const gatewayFailure = (error: FwaiGatewayAccount.FwaiGatewayAccountError) =>
  error.reason === "invalid" ? invalid(error.message) : failed(error.message);

/**
 * Reads the owner's account as their app's Settings does: with the app's own account session.
 * `quota` sends the environment's saved project, so a saved personal plan stays listed.
 */
const accountRead = Effect.fn("FwaiGatewayTool.accountRead")(function* (
  input: FwaiGatewayToolInput & { readonly action: "quota" | "colleagues" },
) {
  if (input.action === "colleagues") {
    const result = yield* requestOriginClient({
      action: "gateway_account",
      operation: "colleagues",
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.projectId == null ? {} : { projectId: input.projectId }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    if (result.action !== "gateway_account") {
      return yield* failed("The app answered another action.");
    }
    if (result.colleagues === undefined) return yield* failed("The app sent no colleagues.");
    return result.colleagues;
  }
  const status = yield* FwaiGatewayAccount.status().pipe(Effect.mapError(gatewayFailure));
  const result = yield* requestOriginClient({
    action: "gateway_account",
    operation: "quota",
    ...(status.projectId === null ? {} : { projectId: status.projectId }),
  });
  if (result.action !== "gateway_account") return yield* failed("The app answered another action.");
  if (result.quota === undefined) return yield* failed("The app sent no quota.");
  return { ...result.quota, projectId: status.projectId } satisfies FwaiGatewayQuota;
});

const read = Effect.fn("FwaiGatewayTool.read")(function* (input: FwaiGatewayToolInput) {
  switch (input.action) {
    case "quota":
    case "colleagues":
      return yield* accountRead({ ...input, action: input.action });
    default:
      return yield* FwaiGatewayAccount.status().pipe(Effect.mapError(gatewayFailure));
  }
});

/**
 * Connects as Settings' switch does: the app the user sent this message from approves the device
 * code with its account. A run no app started fails before any sign-in starts.
 */
const connectWithOriginClient = Effect.gen(function* () {
  const state = yield* FwaiGatewayAccount.status().pipe(Effect.mapError(gatewayFailure));
  if (state.connection.status !== "connected") yield* requestOriginClient({ action: "info" });
  return yield* FwaiGatewayAccount.connect((userCode) =>
    requestOriginClient({ action: "gateway_device_code", userCode }).pipe(
      Effect.flatMap((result) =>
        result.action === "gateway_device_code" && result.approved
          ? Effect.void
          : Effect.fail(failed("Your app did not approve fwai Gateway's sign-in.")),
      ),
    ),
  ).pipe(
    Effect.catchTags({
      FwaiGatewayAccountError: (error) => Effect.fail(gatewayFailure(error)),
    }),
  );
});

const write = Effect.fn("FwaiGatewayTool.write")(function* <R>(
  input: FwaiGatewayToolInput,
  check: Effect.Effect<Caller, OrchestratorMcpFailure, R>,
) {
  yield* check;
  switch (input.action) {
    case "connect":
      return yield* connectWithOriginClient;
    case "disconnect":
      return yield* FwaiGatewayAccount.disconnect().pipe(Effect.mapError(gatewayFailure));
    case "set_routing":
      return yield* FwaiGatewayAccount.setRouting(input.routing ?? {}).pipe(
        Effect.mapError(gatewayFailure),
      );
    case "set_project":
      if (input.projectId === undefined) {
        return yield* invalid(
          "`set_project` needs `projectId` from `quota`, `personal`, or null for the account's default.",
        );
      }
      return yield* FwaiGatewayAccount.setProject(input.projectId).pipe(
        Effect.mapError(gatewayFailure),
      );
    default:
      return yield* invalid(`Unknown action \`${input.action}\`.`);
  }
});

export const layer = McpToolAccess.toLayer(GatewayToolkit, {
  // Every action reads or changes the whole environment's routing, never only this thread's.
  fwai_gateway: McpToolAccess.either(
    (input) => READ_ACTIONS.has(input.action),
    McpToolAccess.reads(read),
    McpToolAccess.writesEnvironment(write),
  ),
});
