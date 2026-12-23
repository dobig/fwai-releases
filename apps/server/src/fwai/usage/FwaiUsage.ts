// fwai: usage and limits as the Usage page and composer show them, for the reset-credit RPC and
// the `fwai_usage` tool alike.
import {
  type FwaiUsageGroupBy,
  type FwaiUsageLimitsResult,
  type FwaiUsageRow,
  type FwaiUsageSummaryResult,
  type ProviderConsumeResetCreditInput,
  ProviderSetupError,
  type ServerProviderUsageLimits,
  UsageDay,
  type UsageModelFilter,
} from "@t3tools/contracts";
import { providersWithLimits } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as UsageService from "../../usage/UsageService.ts";

/**
 * `provider.consumeResetCredit`: redeems a banked reset on a provider instance or on a usage
 * limit source's account.
 */
export const resetCreditConsumer = (
  providerInstances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  usageLimitSources: UsageLimitSources.UsageLimitSources["Service"],
) =>
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (input: ProviderConsumeResetCreditInput) {
    if ("sourceId" in input) return yield* usageLimitSources.consumeResetCredit(input);
    const instance = yield* providerInstances.getInstance(input.instanceId);
    if (instance === undefined || !instance.enabled) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "consume-reset-credit",
        detail: instance ? "This provider is disabled." : "Provider instance not found.",
      });
    }
    if (instance.consumeResetCredit === undefined) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "consume-reset-credit",
        detail: "This provider does not bank reset credits.",
      });
    }
    const outcome = yield* instance.consumeResetCredit(input.creditId).pipe(
      Effect.mapError(
        (error) =>
          new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "consume-reset-credit",
            detail: error.detail,
            cause: error,
          }),
      ),
    );
    return { outcome };
  });

export const consumeResetCredit = Effect.fn("FwaiUsage.consumeResetCredit")(function* (
  input: ProviderConsumeResetCreditInput,
) {
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
  return yield* resetCreditConsumer(providerInstances, usageLimitSources)(input);
});

const limitFields = (limits: ServerProviderUsageLimits) => ({
  windows: limits.windows,
  ...(limits.resetCredits === undefined ? {} : { resetCredits: limits.resetCredits }),
  ...(limits.needsUsageAccess
    ? { unavailable: "The user has not allowed fwai to read this provider's sign-in." }
    : limits.unavailable === undefined
      ? {}
      : { unavailable: limits.unavailable.message ?? limits.unavailable.reason }),
});

const optional = <K extends string>(key: K, value: string | undefined) =>
  (value === undefined ? {} : { [key]: value }) as { readonly [P in K]?: string };

/** Each provider's and usage limit source account's windows and banked resets. */
export const limits = Effect.fn("FwaiUsage.limits")(function* () {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const sources = yield* (yield* UsageLimitSources.UsageLimitSources).current;
  return {
    providers: providersWithLimits(providers).flatMap((provider) => {
      const usageLimits = provider.usageLimits;
      if (usageLimits === undefined) return [];
      const banked = (usageLimits.resetCredits?.availableCount ?? 0) > 0;
      return [
        {
          instanceId: provider.instanceId,
          name: provider.displayName?.trim() || provider.driver,
          driver: provider.driver,
          ...optional("email", provider.auth.email),
          ...optional("plan", provider.auth.label),
          ...limitFields(usageLimits),
          ...(banked ? { resetCredit: { instanceId: provider.instanceId } } : {}),
        },
      ];
    }),
    sources: sources.map((source) => ({
      sourceId: source.id,
      label: source.label,
      ...optional("error", source.error),
      accounts: source.accounts.map((account) => {
        const creditId = account.usageLimits.resetCredits?.nextCreditId;
        return {
          accountId: account.id,
          driver: account.driver,
          ...optional("email", account.email),
          ...optional("plan", account.plan),
          ...limitFields(account.usageLimits),
          ...(creditId === undefined
            ? {}
            : { resetCredit: { sourceId: source.id, accountId: account.id, creditId } }),
        };
      }),
    })),
  } satisfies FwaiUsageLimitsResult;
});

export class FwaiUsageInputError extends Schema.TaggedError<FwaiUsageInputError>()(
  "FwaiUsageInputError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
const MAX_ROWS = 100;
const DEFAULT_GROUP_BY: ReadonlyArray<FwaiUsageGroupBy> = ["provider", "model"];
const decodeDay = Schema.decodeUnknownSync(UsageDay);

const dayIn = (timeZone: string, epochMs: number) =>
  decodeDay(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(epochMs),
  );

const validTimeZone = (timeZone: string) => {
  try {
    return Intl.DateTimeFormat("en-CA", { timeZone }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
};

const emptyRow = (): { -readonly [K in keyof FwaiUsageRow]: FwaiUsageRow[K] } => ({
  costUsd: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  records: 0,
  unpricedRecords: 0,
});

const roundUsd = (usd: number) => Math.round(usd * 10_000) / 10_000;

export interface FwaiUsageSummaryInput {
  readonly sinceDay?: UsageDay | undefined;
  readonly untilDay?: UsageDay | undefined;
  readonly timeZone?: string | undefined;
  readonly groupBy?: ReadonlyArray<FwaiUsageGroupBy> | undefined;
  readonly modelFilter?: UsageModelFilter | undefined;
}

/** Cost and tokens over a range of days, summed per `groupBy` from the Usage page's summary. */
export const summary = Effect.fn("FwaiUsage.summary")(function* (input: FwaiUsageSummaryInput) {
  const timeZone = input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!validTimeZone(timeZone)) {
    return yield* new FwaiUsageInputError({ detail: `Unknown time zone ${timeZone}.` });
  }
  const now = yield* Clock.currentTimeMillis;
  const untilDay = input.untilDay ?? dayIn(timeZone, now);
  const sinceDay = input.sinceDay ?? dayIn(timeZone, now - (DEFAULT_DAYS - 1) * DAY_MS);
  const usage = yield* UsageService.UsageService;
  const read = yield* usage.readSummary({
    sinceDay,
    untilDay,
    timeZone,
    awaitRefresh: true,
    ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
  });
  const groupBy = [...new Set(input.groupBy ?? DEFAULT_GROUP_BY)];
  const total = emptyRow();
  const groups = new Map<string, ReturnType<typeof emptyRow>>();
  for (const bucket of read.buckets) {
    const keys = {
      ...(groupBy.includes("provider") ? { provider: bucket.provider } : {}),
      ...(groupBy.includes("model") ? { model: bucket.model } : {}),
      ...(groupBy.includes("day") ? { day: bucket.day } : {}),
    };
    const key = [keys.provider, keys.model, keys.day].join("\u0000");
    const row = groups.get(key) ?? { ...keys, ...emptyRow() };
    groups.set(key, row);
    for (const target of [row, total]) {
      target.costUsd += bucket.costUsd;
      target.inputTokens += bucket.totals.uncachedInputTokens;
      target.cachedInputTokens += bucket.totals.cachedInputTokens;
      target.cacheCreationTokens += bucket.totals.cacheCreationTokens;
      target.outputTokens += bucket.totals.outputTokens;
      target.records += bucket.records;
      target.unpricedRecords += bucket.unpricedRecords;
    }
  }
  const rows = groupBy.length === 0 ? [] : [...groups.values()];
  rows.sort((a, b) => b.costUsd - a.costUsd);
  const needsAccess = read.accessRequests?.map((request) => request.instanceId) ?? [];
  return {
    sinceDay: read.sinceDay,
    untilDay: read.untilDay,
    timeZone: read.timeZone,
    groupBy,
    total: { ...total, costUsd: roundUsd(total.costUsd) },
    rows: rows.slice(0, MAX_ROWS).map((row) => ({ ...row, costUsd: roundUsd(row.costUsd) })),
    ...(rows.length > MAX_ROWS ? { omittedRows: rows.length - MAX_ROWS } : {}),
    pricing: read.pricing,
    sources: read.sources.map((source) => ({
      provider: source.fingerprint.provider,
      status: source.status,
      ...(source.message === null ? {} : { message: source.message }),
    })),
    ...(needsAccess.length === 0 ? {} : { needsAccess }),
  } satisfies FwaiUsageSummaryResult;
});

/** Fetches a fresh rate table now, as the Usage page's refresh does. */
export const refreshRates = Effect.fn("FwaiUsage.refreshRates")(function* () {
  const usage = yield* UsageService.UsageService;
  return { pricing: yield* usage.refreshRates };
});
