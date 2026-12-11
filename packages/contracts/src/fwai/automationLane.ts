import * as DateTime from "effect/DateTime";

import { isListedThreadLineage, type OrchestrationV2ThreadShell } from "../orchestrationV2.ts";
import type { FwaiAutomationLaneRow } from "./orchestrationV2.ts";

/** Settled automation threads a snapshot keeps (and ties), as Settled keeps 25 of its own. */
export const AUTOMATION_SETTLED_KEPT = 25;

/**
 * A settled top-level thread a scheduled task's run opened, settled before `beforeMs`: the
 * Automations lane's `isOlderSettledThreadShell`, which the server counts and clients subtract.
 */
export function isOlderSettledAutomationShell(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "lineage" | "delegatedFrom" | "settledOverride" | "settledAt"
  > &
    FwaiAutomationLaneRow,
  beforeMs: number,
): boolean {
  return (
    thread.fwaiScheduledTaskId != null &&
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom == null &&
    thread.settledOverride === "settled" &&
    thread.settledAt !== null &&
    DateTime.toEpochMillis(thread.settledAt) < beforeMs
  );
}
