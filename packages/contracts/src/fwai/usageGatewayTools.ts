import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "../providerInstance.ts";
import {
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditResult,
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
} from "../providerUsageLimits.ts";
import {
  UsageDay,
  UsageModelFilter,
  UsagePricing,
  UsageProviderKind,
  UsageSourceStatus,
} from "../usage.ts";
import { UsageLimitSourceId } from "../usageLimitSourceId.ts";

/** fwai: what agents pass and get back from `fwai_usage` and `fwai_gateway`. */

export const FwaiUsageToolAction = Schema.Literals([
  "summary",
  "limits",
  "refresh_rates",
  "consume_reset_credit",
]);
export type FwaiUsageToolAction = typeof FwaiUsageToolAction.Type;

export const FwaiUsageGroupBy = Schema.Literals(["provider", "model", "day"]);
export type FwaiUsageGroupBy = typeof FwaiUsageGroupBy.Type;

export const FwaiUsageToolInput = Schema.Struct({
  action: FwaiUsageToolAction,
  /** `summary`: inclusive days (YYYY-MM-DD); the last 7 days when omitted. */
  sinceDay: Schema.optional(UsageDay),
  untilDay: Schema.optional(UsageDay),
  /** IANA zone the days are in; the environment's own when omitted. */
  timeZone: Schema.optional(TrimmedNonEmptyString),
  /** `summary` rows, grouped by these (default provider and model); [] gives the total only. */
  groupBy: Schema.optional(Schema.Array(FwaiUsageGroupBy)),
  modelFilter: Schema.optional(UsageModelFilter),
  /** `consume_reset_credit`: an account's `resetCredit` from `limits`, as given there. */
  credit: Schema.optional(ProviderConsumeResetCreditInput),
});
export type FwaiUsageToolInput = typeof FwaiUsageToolInput.Type;

export const FwaiUsageRow = Schema.Struct({
  provider: Schema.optional(UsageProviderKind),
  model: Schema.optional(TrimmedNonEmptyString),
  day: Schema.optional(UsageDay),
  costUsd: Schema.Number,
  inputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
});
export type FwaiUsageRow = typeof FwaiUsageRow.Type;

export const FwaiUsageSummaryResult = Schema.Struct({
  sinceDay: UsageDay,
  untilDay: UsageDay,
  timeZone: TrimmedNonEmptyString,
  groupBy: Schema.Array(FwaiUsageGroupBy),
  total: FwaiUsageRow,
  /** Costliest first. */
  rows: Schema.Array(FwaiUsageRow),
  /** Rows left out past the first 100; narrow the range or group by less. */
  omittedRows: Schema.optional(NonNegativeInt),
  pricing: UsagePricing,
  /** Transcript folders read, one per provider and machine; a failed one is missing from rows. */
  sources: Schema.Array(
    Schema.Struct({
      provider: UsageProviderKind,
      status: UsageSourceStatus,
      message: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  /** Providers whose usage files the user has not allowed fwai to read; not counted. */
  needsAccess: Schema.optional(Schema.Array(ProviderInstanceId)),
});
export type FwaiUsageSummaryResult = typeof FwaiUsageSummaryResult.Type;

const FwaiLimitAccountFields = {
  driver: ProviderDriverKind,
  email: Schema.optional(TrimmedNonEmptyString),
  plan: Schema.optional(TrimmedNonEmptyString),
  windows: Schema.Array(ServerProviderUsageWindow),
  resetCredits: Schema.optional(ServerProviderResetCredits),
  /** Pass as `credit` to `consume_reset_credit`; present only while a reset is banked. */
  resetCredit: Schema.optional(ProviderConsumeResetCreditInput),
  unavailable: Schema.optional(TrimmedNonEmptyString),
};

export const FwaiUsageLimitsResult = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      name: TrimmedNonEmptyString,
      ...FwaiLimitAccountFields,
    }),
  ),
  /** Usage limit sources (Settings), each with the accounts it routes to. */
  sources: Schema.Array(
    Schema.Struct({
      sourceId: UsageLimitSourceId,
      label: TrimmedNonEmptyString,
      error: Schema.optional(TrimmedNonEmptyString),
      accounts: Schema.Array(
        Schema.Struct({ accountId: TrimmedNonEmptyString, ...FwaiLimitAccountFields }),
      ),
    }),
  ),
});
export type FwaiUsageLimitsResult = typeof FwaiUsageLimitsResult.Type;

export const FwaiUsageToolResult = Schema.Union([
  FwaiUsageSummaryResult,
  FwaiUsageLimitsResult,
  Schema.Struct({ pricing: UsagePricing }),
  ProviderConsumeResetCreditResult,
]);
export type FwaiUsageToolResult = typeof FwaiUsageToolResult.Type;

export const FwaiGatewayToolAction = Schema.Literals([
  "status",
  "quota",
  "colleagues",
  "connect",
  "set_routing",
  "set_project",
  "disconnect",
]);
export type FwaiGatewayToolAction = typeof FwaiGatewayToolAction.Type;

export const FwaiGatewayToolInput = Schema.Struct({
  action: FwaiGatewayToolAction,
  /** `set_routing`: the switches to change; omitted ones stay. */
  routing: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      claude: Schema.optional(Schema.Boolean),
      codex: Schema.optional(Schema.Boolean),
    }),
  ),
  /**
   * `set_project`: the default quota project (`personal` for the personal plan, null for the
   * account's default). `colleagues`: only that project's members.
   */
  projectId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** `colleagues`: username prefix. */
  query: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  cursor: Schema.optional(TrimmedNonEmptyString),
});
export type FwaiGatewayToolInput = typeof FwaiGatewayToolInput.Type;

/**
 * The connection as the agent sees it: a pending sign-in shows no code or link, since the user's
 * own app approves it.
 */
export const FwaiGatewayToolConnection = Schema.Union([
  Schema.Struct({ status: Schema.Literal("signed-out") }),
  Schema.Struct({ status: Schema.Literal("pending"), expiresAt: IsoDateTime }),
  Schema.Struct({
    status: Schema.Literal("connected"),
    username: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ status: Schema.Literal("error"), message: Schema.String }),
]);

export const FwaiGatewayStatus = Schema.Struct({
  connection: FwaiGatewayToolConnection,
  /** The switches as saved; they route only while `connection` is connected. */
  routing: Schema.Struct({
    enabled: Schema.Boolean,
    claude: Schema.Boolean,
    codex: Schema.Boolean,
  }),
  /** Whether new Claude and Codex threads go through fwai Gateway now. */
  routes: Schema.Struct({ claude: Schema.Boolean, codex: Schema.Boolean }),
  projectId: Schema.NullOr(TrimmedNonEmptyString),
});
export type FwaiGatewayStatus = typeof FwaiGatewayStatus.Type;

const FwaiQuotaWindows = {
  fiveHourPercent: Schema.NullOr(Schema.Number),
  weeklyPercent: Schema.NullOr(Schema.Number),
};

/** The account's plan and organization quota, as the signed-in client reads them. */
export const FwaiGatewayAccountQuota = Schema.Struct({
  plan: Schema.Struct({
    planLabel: Schema.NullOr(Schema.String),
    ...FwaiQuotaWindows,
    fiveHourResetsAt: Schema.NullOr(Schema.String),
    weeklyResetsAt: Schema.NullOr(Schema.String),
  }),
  /** Null outside an organization. */
  organization: Schema.NullOr(
    Schema.Struct({
      organizationName: Schema.String,
      currentProjectId: Schema.NullOr(Schema.String),
      projects: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          kind: Schema.Literals(["project", "personal"]),
          name: Schema.String,
          usable: Schema.Boolean,
          ...FwaiQuotaWindows,
          exhausted: Schema.Boolean,
        }),
      ),
    }),
  ),
});
export type FwaiGatewayAccountQuota = typeof FwaiGatewayAccountQuota.Type;

export const FwaiGatewayQuota = Schema.Struct({
  ...FwaiGatewayAccountQuota.fields,
  /** This environment's default quota project (`set_project`). */
  projectId: Schema.NullOr(TrimmedNonEmptyString),
});
export type FwaiGatewayQuota = typeof FwaiGatewayQuota.Type;

export const FwaiGatewayColleagues = Schema.Struct({
  /** False outside an organization; `members` is then empty. */
  inOrganization: Schema.Boolean,
  members: Schema.Array(
    Schema.Struct({
      userId: Schema.String,
      username: Schema.String,
      role: Schema.Literals(["owner", "member"]),
      projectIds: Schema.Array(Schema.String),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});
export type FwaiGatewayColleagues = typeof FwaiGatewayColleagues.Type;

export const FwaiGatewayToolResult = Schema.Union([
  FwaiGatewayStatus,
  FwaiGatewayQuota,
  FwaiGatewayColleagues,
]);
export type FwaiGatewayToolResult = typeof FwaiGatewayToolResult.Type;
