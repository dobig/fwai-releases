import type { RunId } from "@t3tools/contracts";

/**
 * In someone else's shared thread (#20) a collaborator manages only the runs it started:
 * `ownRunIds` lists them, and is null for the owner, who manages every run.
 */
export function fwaiQueuedRunAccess(
  ownRunIds: ReadonlySet<RunId> | null | undefined,
  activeRun: { readonly id: RunId } | null,
) {
  const own = ownRunIds ?? null;
  const mine = (runId: RunId) => own === null || own.has(runId);
  return {
    mine,
    /** Reordering moves everyone's messages, so only the owner does it. */
    ownsQueue: own === null,
    /** Steering sends into the live turn, so that turn must be this account's too. */
    activeRunMine: activeRun !== null && mine(activeRun.id),
    /** A message still being sent has no run yet and offers no send action. */
    mineItem: (runId: RunId | null) => runId !== null && mine(runId),
  };
}
