import type { RuntimeMode } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const runtimeModeRank: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/** The narrower of two modes. */
export function narrowerRuntimeMode(mode: RuntimeMode, ceiling: RuntimeMode | undefined) {
  return ceiling !== undefined && runtimeModeRank[ceiling] < runtimeModeRank[mode] ? ceiling : mode;
}

/**
 * A run's policy held under its ceiling (#20). Project approval and sandbox overrides go too: they
 * can be broader than the ceiling's own defaults.
 */
export function capRuntimePolicy(
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ceiling: RuntimeMode | undefined,
): ProviderAdapter.ProviderAdapterV2RuntimePolicy {
  const runtimeMode = narrowerRuntimeMode(policy.runtimeMode, ceiling);
  if (runtimeMode === policy.runtimeMode) return policy;
  const { approvalPolicy: _approval, sandboxPolicy: _sandbox, ...rest } = policy;
  return { ...rest, runtimeMode };
}

/**
 * A run's policy under its ceiling. A group chat run also answers the provider's approval for the
 * group's schedule tools itself: what they may do is checked server-side, and the relay runs no
 * group task before a group owner or admin confirms it, so the bot's owner is not asked.
 */
export const capRunPolicy = (
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  run: {
    readonly runtimeModeCeiling?: RuntimeMode | undefined;
    readonly originBotDeliveryId?: string | undefined;
  },
): ProviderAdapter.ProviderAdapterV2RuntimePolicy => {
  const capped = capRuntimePolicy(policy, run.runtimeModeCeiling);
  return run.originBotDeliveryId === undefined
    ? capped
    : { ...capped, approveGroupScheduleTools: true };
};
