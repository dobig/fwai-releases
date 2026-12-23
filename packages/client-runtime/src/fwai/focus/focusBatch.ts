// fwai: answering a group of routine approvals with one tap. The group is what the screen
// showed when the user tapped; each request is checked again just before it is sent.
import type { RuntimeRequestId, ScopedThreadRef } from "@t3tools/contracts";

import { threadKey } from "../../state/entities.ts";
import type { AtomCommandResult } from "../../state/runtime.ts";
import type { ThreadPendingApproval } from "../../state/threadRequests.ts";
import {
  focusApprovalAllowsSession,
  isRoutineFocusApproval,
  type FocusApprovalAccess,
} from "./focusApprovals.ts";

/** A batch never sends `acceptAlways`: that writes a permanent rule. */
export type FocusBatchDecision = "accept" | "acceptForSession";

export interface FocusBatchTarget {
  readonly ref: ScopedThreadRef;
  readonly requestId: RuntimeRequestId;
}

export type FocusBatchOutcome =
  | "answered"
  | "failed"
  /** No longer pending: answered elsewhere, expired or cancelled. */
  | "gone"
  /** Still pending but no longer routine, or without the chosen answer; left for its own card. */
  | "skipped"
  /** Already being answered by an earlier tap. */
  | "inFlight";

export interface FocusBatchResult {
  readonly target: FocusBatchTarget;
  readonly outcome: FocusBatchOutcome;
}

export interface FocusBatchResponderOptions {
  /** `respondToApproval` for the target's thread. */
  readonly respond: (
    target: FocusBatchTarget,
    decision: FocusBatchDecision,
  ) => Promise<AtomCommandResult<unknown, unknown> | undefined>;
  /** The request as it stands now, or null once it is no longer pending. */
  readonly current: (target: FocusBatchTarget) => {
    readonly approval: ThreadPendingApproval;
    readonly access: FocusApprovalAccess;
  } | null;
  readonly concurrency?: number;
}

const DEFAULT_CONCURRENCY = 4;

const targetKey = (target: FocusBatchTarget) =>
  JSON.stringify([threadKey(target.ref), target.requestId]);

/** Keep one per screen so a second tap sees the requests the first is still answering. */
export function createFocusBatchResponder(options: FocusBatchResponderOptions) {
  const inFlight = new Set<string>();
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);

  const answer = async (
    target: FocusBatchTarget,
    decision: FocusBatchDecision,
  ): Promise<FocusBatchOutcome> => {
    const key = targetKey(target);
    if (inFlight.has(key)) return "inFlight";
    const current = options.current(target);
    if (current === null) return "gone";
    if (
      !isRoutineFocusApproval(current.approval, current.access) ||
      (decision === "acceptForSession" && !focusApprovalAllowsSession(current.approval))
    ) {
      return "skipped";
    }
    inFlight.add(key);
    try {
      const result = await options.respond(target, decision);
      return result?._tag === "Success" ? "answered" : "failed";
    } catch {
      return "failed";
    } finally {
      inFlight.delete(key);
    }
  };

  return {
    isAnswering: (target: FocusBatchTarget) => inFlight.has(targetKey(target)),
    /** Answers exactly `targets`, at most `concurrency` at a time, one result each in order. */
    async run(
      targets: ReadonlyArray<FocusBatchTarget>,
      decision: FocusBatchDecision,
    ): Promise<ReadonlyArray<FocusBatchResult>> {
      const unique = [...new Map(targets.map((target) => [targetKey(target), target])).values()];
      const outcomes: FocusBatchOutcome[] = Array.from({ length: unique.length });
      let next = 0;
      const worker = async () => {
        while (next < unique.length) {
          const index = next++;
          outcomes[index] = await answer(unique[index]!, decision);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
      return unique.map((target, index) => ({ target, outcome: outcomes[index]! }));
    },
  };
}
