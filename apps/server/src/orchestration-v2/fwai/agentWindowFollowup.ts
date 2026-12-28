// fwai: a follow-up to a task of the personal agent's window binds to the user's own work there. A
// scheduled check-in may be the window's latest run, and a task bound to it would wake the window
// with nobody to ask, so its permission requests could not be decided.
import type { OrchestrationV2Run, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import { followUpOwnerRun } from "../CommandPolicy.ts";
import type { ProjectionStoreV2 } from "../ProjectionStore.ts";

/**
 * The parent's run a follow-up binds to, as upstream picks it from `runs` (the active ones and the
 * last that ran). In the agent's window, an attended follow-up skips the unattended runs.
 */
export const makeFollowUpOwner = (
  projections: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
) =>
  Effect.fn("fwai.agentWindow.followUpOwner")(function* (
    parentThreadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
    followUp: Pick<OrchestrationV2Run, "unattended">,
  ) {
    const found = followUpOwnerRun(runs);
    if (
      found?.unattended !== true ||
      followUp.unattended === true ||
      !isAgentWindowThreadId(parentThreadId)
    ) {
      return found;
    }
    const window = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
    return followUpOwnerRun(window.runs.filter((run) => run.unattended !== true)) ?? found;
  });
