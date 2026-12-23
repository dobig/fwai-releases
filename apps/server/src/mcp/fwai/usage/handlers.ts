import {
  type FwaiUsageToolInput,
  type OrchestratorMcpFailure,
  type ProviderSetupError,
  type UsageLimitSourceError,
  type UsageReadError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FwaiUsage from "../../../fwai/usage/FwaiUsage.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import type { Caller } from "../../threadAccess.ts";
import { failed, invalid } from "../secretInput.ts";
import { UsageToolkit } from "./tools.ts";

const readFailure = (error: UsageReadError | FwaiUsage.FwaiUsageInputError) =>
  error._tag === "UsageReadError" && error.reason === "scanFailed"
    ? failed(error.message)
    : invalid(error.message);

const read = Effect.fn("FwaiUsageTool.read")(function* (input: FwaiUsageToolInput) {
  if (input.action === "limits") return yield* FwaiUsage.limits();
  return yield* FwaiUsage.summary(input).pipe(Effect.mapError(readFailure));
});

const creditFailure = (error: ProviderSetupError | UsageLimitSourceError) =>
  error._tag === "ProviderSetupError" ? invalid(error.message) : failed(error.message);

const write = Effect.fn("FwaiUsageTool.write")(function* <R>(
  input: FwaiUsageToolInput,
  check: Effect.Effect<Caller, OrchestratorMcpFailure, R>,
) {
  yield* check;
  if (input.action === "refresh_rates") return yield* FwaiUsage.refreshRates();
  if (input.credit === undefined) {
    return yield* invalid(
      "`consume_reset_credit` needs `credit`: an account's `resetCredit` from `limits`.",
    );
  }
  return yield* FwaiUsage.consumeResetCredit(input.credit).pipe(Effect.mapError(creditFailure));
});

export const layer = McpToolAccess.toLayer(UsageToolkit, {
  // Reads and resets cover the whole environment's providers, never only this thread's.
  fwai_usage: McpToolAccess.either(
    (input) => input.action === "summary" || input.action === "limits",
    McpToolAccess.reads(read),
    McpToolAccess.writesEnvironment(write),
  ),
});
