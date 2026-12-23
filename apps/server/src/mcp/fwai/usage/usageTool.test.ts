// fwai_usage from the tool call through FwaiUsage to the usage, provider and usage limit source
// services: summaries are grouped from the Usage page's buckets, limits list banked resets, and
// redeeming one spends it on the provider or the hub account.
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ProviderConsumeResetCreditOutcome,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  type ServerProvider,
  ThreadId,
  type UsageBucket,
  UsageDay,
  UsageLimitSourceError,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpServer } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiMcpToolList from "../../../../testkit/fwai/FwaiMcpToolList.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as UsageService from "../../../usage/UsageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as UsageHandlers from "./handlers.ts";
import { UsageToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:usage-tool");
const CLAUDE = ProviderInstanceId.make("claude");
const CODEX = ProviderInstanceId.make("codex");
const HUB = UsageLimitSourceId.make("hub");
const checkedAt = "2026-12-20T11:00:00.000Z";
const sessionWindow = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 92,
  resetsAt: "2026-12-20T14:00:00.000Z",
} as const;

const bucket = (
  day: string,
  provider: UsageBucket["provider"],
  model: string,
  costUsd: number,
  outputTokens: number,
): UsageBucket => ({
  day: UsageDay.make(day),
  provider,
  model,
  totals: {
    uncachedInputTokens: 100,
    cachedInputTokens: 10,
    cacheCreationTokens: 1,
    outputTokens,
    reasoningTokens: 0,
  },
  costUsd,
  cacheSavingsUsd: 0,
  costSource: "modelPriced",
  records: 2,
  unpricedRecords: 0,
  sessions: 1,
});

const BUCKETS: ReadonlyArray<UsageBucket> = [
  bucket("2026-12-19", "claude", "claude-opus-5-5", 1.25, 500),
  bucket("2026-12-20", "claude", "claude-opus-5-5", 2.5, 700),
  bucket("2026-12-20", "claude", "claude-haiku-5-5", 0.05, 50),
  bucket("2026-12-20", "codex", "gpt-6.1", 0.75, 300),
];

const pricing = (status: "fresh" | "cached") => ({
  status,
  source: "litellm",
  fetchedAt: "2026-12-20T00:00:00.000Z",
  knownModels: 4695,
});

interface World {
  readonly summaryInputs: Ref.Ref<ReadonlyArray<UsageSummaryInput>>;
  readonly rateRefreshes: Ref.Ref<number>;
  /** Claude's banked weekly resets. */
  readonly claudeCredits: Ref.Ref<number>;
  /** The hub account's next banked reset, until it is spent. */
  readonly hubCredit: Ref.Ref<string | null>;
}

const world = Layer.effect(
  UsageService.UsageService,
  Effect.gen(function* () {
    const summaryInputs = yield* Ref.make<ReadonlyArray<UsageSummaryInput>>([]);
    const rateRefreshes = yield* Ref.make(0);
    return UsageService.UsageService.of({
      readSummary: (input: UsageSummaryInput) =>
        Ref.update(summaryInputs, (inputs) => [...inputs, input]).pipe(
          Effect.as({
            contractVersion: 6,
            readAt: "2026-12-20T12:00:00.000Z",
            timeZone: input.timeZone,
            sinceDay: input.sinceDay,
            untilDay: input.untilDay,
            buckets: BUCKETS,
            sources: [
              {
                fingerprint: {
                  hostId: "host",
                  provider: "claude",
                  resolvedHomePath: "/home/user/.claude",
                  volumeId: "1:2",
                },
                status: "ok",
                scannedFiles: 3,
                skippedFiles: 0,
                malformedRecords: 0,
                distinctSessions: 3,
                message: null,
              },
            ],
            pricing: pricing("cached"),
            scanDurationMs: 12,
            accessRequests: [
              {
                instanceId: ProviderInstanceId.make("grok"),
                driver: ProviderDriverKind.make("grok"),
                provider: "grok",
                paths: [],
              },
            ],
          } satisfies UsageSummary),
        ),
      refreshRates: Ref.updateAndGet(rateRefreshes, (n) => n + 1).pipe(Effect.as(pricing("fresh"))),
      summaryInputs,
      rateRefreshes,
    } as unknown as UsageService.UsageService["Service"]);
  }),
);

const worldRefs = Effect.gen(function* () {
  const usage = (yield* UsageService.UsageService) as unknown as Pick<
    World,
    "summaryInputs" | "rateRefreshes"
  >;
  const sources = (yield* UsageLimitSources.UsageLimitSources) as unknown as Pick<
    World,
    "hubCredit"
  >;
  const instances = (yield* ProviderInstanceRegistry.ProviderInstanceRegistry) as unknown as Pick<
    World,
    "claudeCredits"
  >;
  return { ...usage, ...sources, ...instances } satisfies World;
});

const claudeProvider = (credits: number): ServerProvider => ({
  instanceId: CLAUDE,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", email: "ada@acme.test", label: "Max" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt,
    windows: [sessionWindow],
    resetCredits: { availableCount: credits },
  },
});

const codexProvider: ServerProvider = {
  instanceId: CODEX,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt,
    windows: [],
    unavailable: { reason: "probeFailed", message: "Codex usage could not be read." },
  },
};

const providers = Layer.effect(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  Effect.gen(function* () {
    const claudeCredits = yield* Ref.make(1);
    const claude = {
      enabled: true,
      consumeResetCredit: () =>
        Ref.modify(claudeCredits, (n): [ProviderConsumeResetCreditOutcome, number] =>
          n > 0 ? ["reset", n - 1] : ["noCredit", n],
        ),
    } as Partial<ProviderInstance> as ProviderInstance;
    const disabled = { enabled: false } as Partial<ProviderInstance> as ProviderInstance;
    return {
      getInstance: (id: ProviderInstanceId) =>
        Effect.succeed(id === CLAUDE ? claude : id === CODEX ? disabled : undefined),
      claudeCredits,
    } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  }),
);

const registry = Layer.effect(
  ProviderRegistry.ProviderRegistry,
  Effect.gen(function* () {
    const { claudeCredits } =
      (yield* ProviderInstanceRegistry.ProviderInstanceRegistry) as unknown as World;
    return {
      getProviders: Ref.get(claudeCredits).pipe(
        Effect.map((credits) => [claudeProvider(credits), codexProvider]),
      ),
    } as Partial<
      ProviderRegistry.ProviderRegistry["Service"]
    > as ProviderRegistry.ProviderRegistry["Service"];
  }),
);

const sources = Layer.effect(
  UsageLimitSources.UsageLimitSources,
  Effect.gen(function* () {
    const hubCredit = yield* Ref.make<string | null>("credit-7");
    const snapshot = (creditId: string | null): UsageLimitSourceSnapshot => ({
      id: HUB,
      kind: "cliproxy",
      label: "Team hub",
      checkedAt,
      accounts: [
        {
          id: "acct-1",
          driver: ProviderDriverKind.make("codex"),
          email: "ops@acme.test",
          usageLimits: {
            checkedAt,
            windows: [{ ...sessionWindow, usedPercent: 100 }],
            ...(creditId === null
              ? {}
              : { resetCredits: { availableCount: 1, nextCreditId: creditId } }),
          },
        },
      ],
    });
    return {
      current: Ref.get(hubCredit).pipe(Effect.map((credit) => [snapshot(credit)])),
      consumeResetCredit: (input: { readonly accountId: string; readonly creditId: string }) =>
        Ref.modify(hubCredit, (credit) =>
          credit !== null && credit === input.creditId && input.accountId === "acct-1"
            ? [true, null]
            : [false, credit],
        ).pipe(
          Effect.flatMap((spent) =>
            spent
              ? Effect.succeed({ outcome: "reset" as const })
              : Effect.fail(new UsageLimitSourceError({ detail: "That reset is gone." })),
          ),
        ),
      hubCredit,
    } as unknown as UsageLimitSources.UsageLimitSources["Service"];
  }),
);

const layer = McpToolAccess.HandlersLayer.layer(UsageHandlers.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      world,
      registry.pipe(Layer.provideMerge(providers)),
      sources,
      Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (id: ThreadId) =>
          Effect.succeed({ ...liveThreadShell(id), projectId: ProjectId.make("project:usage") }),
      } as Partial<
        ThreadManagementService.ThreadManagementService["Service"]
      > as ThreadManagementService.ThreadManagementService["Service"]),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:usage-tool"),
        requestNamespace: "provider:usage-tool",
        thread: {
          threadId,
          providerSessionId: "provider:usage-tool",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
    ),
  ),
);

const callUsage = (params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* UsageToolkit;
    const results = yield* toolkit
      .handle("fwai_usage", params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return (results.at(-1)?.result ?? {}) as Record<string, unknown>;
  });

const row = (
  fields: Record<string, unknown>,
  costUsd: number,
  outputTokens: number,
  records: number,
) => ({
  ...fields,
  costUsd,
  inputTokens: (100 * records) / 2,
  cachedInputTokens: (10 * records) / 2,
  cacheCreationTokens: records / 2,
  outputTokens,
  records,
  unpricedRecords: 0,
});

it.layer(layer)("fwai_usage", (it) => {
  it.effect("sums the last 7 days by provider and model, costliest first", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00.000Z"));
      const { summaryInputs } = yield* worldRefs;
      const result = yield* callUsage({ action: "summary", timeZone: "UTC" });
      expect((yield* Ref.get(summaryInputs)).at(-1)).toEqual({
        sinceDay: "2026-12-14",
        untilDay: "2026-12-20",
        timeZone: "UTC",
        awaitRefresh: true,
      });
      expect(result).toEqual({
        sinceDay: "2026-12-14",
        untilDay: "2026-12-20",
        timeZone: "UTC",
        groupBy: ["provider", "model"],
        total: row({}, 4.55, 1550, 8),
        rows: [
          row({ provider: "claude", model: "claude-opus-5-5" }, 3.75, 1200, 4),
          row({ provider: "codex", model: "gpt-6.1" }, 0.75, 300, 2),
          row({ provider: "claude", model: "claude-haiku-5-5" }, 0.05, 50, 2),
        ],
        pricing: pricing("cached"),
        sources: [{ provider: "claude", status: "ok" }],
        needsAccess: ["grok"],
      });
    }),
  );

  it.effect("groups by day for a given range and model filter, or totals only", () =>
    Effect.gen(function* () {
      const { summaryInputs } = yield* worldRefs;
      const modelFilter = { include: [{ provider: "claude", model: "claude-opus-5-5" }] };
      const byDay = yield* callUsage({
        action: "summary",
        sinceDay: "2026-12-01",
        untilDay: "2026-12-20",
        timeZone: "Asia/Shanghai",
        groupBy: ["day"],
        modelFilter,
      });
      expect((yield* Ref.get(summaryInputs)).at(-1)).toEqual({
        sinceDay: "2026-12-01",
        untilDay: "2026-12-20",
        timeZone: "Asia/Shanghai",
        awaitRefresh: true,
        modelFilter,
      });
      expect(byDay.rows).toEqual([
        row({ day: "2026-12-20" }, 3.3, 1050, 6),
        row({ day: "2026-12-19" }, 1.25, 500, 2),
      ]);
      const totalOnly = yield* callUsage({ action: "summary", groupBy: [], timeZone: "UTC" });
      expect(totalOnly.rows).toEqual([]);
      expect(totalOnly.total).toEqual(row({}, 4.55, 1550, 8));
    }),
  );

  it.effect("refuses an unknown time zone before reading anything", () =>
    Effect.gen(function* () {
      const { summaryInputs } = yield* worldRefs;
      const before = (yield* Ref.get(summaryInputs)).length;
      const result = yield* callUsage({ action: "summary", timeZone: "Mars/Olympus" });
      expect(result).toMatchObject({ _tag: "OrchestratorMcpFailure", code: "invalid_request" });
      expect((yield* Ref.get(summaryInputs)).length).toBe(before);
    }),
  );

  it.effect("refreshes the rate table", () =>
    Effect.gen(function* () {
      const { rateRefreshes } = yield* worldRefs;
      const before = yield* Ref.get(rateRefreshes);
      expect(yield* callUsage({ action: "refresh_rates" })).toEqual({ pricing: pricing("fresh") });
      expect(yield* Ref.get(rateRefreshes)).toBe(before + 1);
    }),
  );

  it.effect("lists limits with banked resets and spends one on the provider", () =>
    Effect.gen(function* () {
      const { claudeCredits } = yield* worldRefs;
      yield* Ref.set(claudeCredits, 1);
      const before = (yield* callUsage({ action: "limits" })) as {
        providers: ReadonlyArray<Record<string, unknown>>;
      };
      expect(before.providers).toEqual([
        {
          instanceId: "claude",
          name: "Claude",
          driver: "claudeAgent",
          email: "ada@acme.test",
          plan: "Max",
          windows: [sessionWindow],
          resetCredits: { availableCount: 1 },
          resetCredit: { instanceId: "claude" },
        },
        {
          instanceId: "codex",
          name: "codex",
          driver: "codex",
          windows: [],
          unavailable: "Codex usage could not be read.",
        },
      ]);
      const credit = before.providers[0]?.resetCredit;
      expect(yield* callUsage({ action: "consume_reset_credit", credit })).toEqual({
        outcome: "reset",
      });
      expect(yield* Ref.get(claudeCredits)).toBe(0);
      const after = (yield* callUsage({ action: "limits" })) as {
        providers: ReadonlyArray<Record<string, unknown>>;
      };
      expect(after.providers[0]).toMatchObject({ resetCredits: { availableCount: 0 } });
      expect(after.providers[0]).not.toHaveProperty("resetCredit");
      expect(yield* callUsage({ action: "consume_reset_credit", credit })).toEqual({
        outcome: "noCredit",
      });
    }),
  );

  it.effect("spends a hub account's banked reset, once", () =>
    Effect.gen(function* () {
      const { hubCredit } = yield* worldRefs;
      const limits = (yield* callUsage({ action: "limits" })) as {
        sources: ReadonlyArray<{ accounts: ReadonlyArray<Record<string, unknown>> }>;
      };
      expect(limits.sources).toEqual([
        {
          sourceId: "hub",
          label: "Team hub",
          accounts: [
            {
              accountId: "acct-1",
              driver: "codex",
              email: "ops@acme.test",
              windows: [{ ...sessionWindow, usedPercent: 100 }],
              resetCredits: { availableCount: 1, nextCreditId: "credit-7" },
              resetCredit: { sourceId: "hub", accountId: "acct-1", creditId: "credit-7" },
            },
          ],
        },
      ]);
      const credit = limits.sources[0]?.accounts[0]?.resetCredit;
      expect(yield* callUsage({ action: "consume_reset_credit", credit })).toEqual({
        outcome: "reset",
      });
      expect(yield* Ref.get(hubCredit)).toBeNull();
      const again = yield* callUsage({ action: "consume_reset_credit", credit });
      expect(again).toMatchObject({ code: "orchestration_error", message: "That reset is gone." });
    }),
  );

  it.effect("refuses a reset on a disabled provider or without a credit", () =>
    Effect.gen(function* () {
      expect(
        yield* callUsage({ action: "consume_reset_credit", credit: { instanceId: "codex" } }),
      ).toMatchObject({ code: "invalid_request", message: "This provider is disabled." });
      expect(yield* callUsage({ action: "consume_reset_credit" })).toMatchObject({
        code: "invalid_request",
      });
    }),
  );
});

it.effect("is fwai_usage in source and fwai_code_usage to agents", () =>
  Effect.gen(function* () {
    expect(Object.keys(UsageToolkit.tools)).toEqual(["fwai_usage"]);
    const names = (yield* McpServer.McpServer).tools.map(({ tool }) => tool.name);
    expect(names).toContain("fwai_code_usage");
    expect(names).not.toContain("fwai_usage");
  }).pipe(Effect.provide(FwaiMcpToolList.layerRegisteredTools)),
);
