import {
  FwaiUsageToolInput,
  FwaiUsageToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as UsageService from "../../../usage/UsageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: the Usage page and the composer's usage limits, for agents.

const UsageTool = Tool.make("fwai_usage", {
  description:
    "AI usage, cost and usage limits for this whole environment: every project and thread here, not only this thread. summary: cost and tokens from provider transcripts for `sinceDay`..`untilDay` (YYYY-MM-DD, default the last 7 days, in `timeZone`, default the environment's), one row per `groupBy` value (provider, model, day; default provider and model; [] for the total only), costliest first; `modelFilter` {include?, exclude?: [{provider?, model}]} narrows it. limits: each provider's and usage limit source account's windows (percent used, when they reset) and banked resets. refresh_rates: fetch the latest model price table now. consume_reset_credit: `credit` is an account's `resetCredit` from `limits` (add `creditId` from its `resetCredits.options` to pick one kind); it spends one banked reset and cannot be undone.",
  parameters: FwaiUsageToolInput,
  success: FwaiUsageToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UsageService.UsageService,
    ProviderRegistry.ProviderRegistry,
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    UsageLimitSources.UsageLimitSources,
  ],
})
  .annotate(Tool.Title, "Usage and limits")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const UsageToolkit = Toolkit.make(UsageTool);
