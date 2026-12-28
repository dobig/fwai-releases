// fwai: the user's "approve for me" for one supervised task of the personal agent's window. Kept in
// the agent's own record by the task's thread, so it reaches no other task and none below it, and
// with the mode it was given for: in another mode it was never said.
import { RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const AgentTaskGrant = Schema.Struct({ threadId: ThreadId, mode: RuntimeMode });
export type AgentTaskGrant = typeof AgentTaskGrant.Type;

/** Far more than run at once; the oldest go first. */
const KEPT = 200;

/** Modes the user picks to answer requests themselves: the window decides only when told to. */
export const isSupervisedMode = (mode: RuntimeMode) =>
  mode === "approval-required" || mode === "auto-accept-edits";

export const isApprovedTask = (
  grants: ReadonlyArray<AgentTaskGrant>,
  threadId: string,
  mode: RuntimeMode,
) => grants.some((grant) => grant.threadId === threadId && grant.mode === mode);

/** `mode` null takes it back. */
export const withTaskGrant = (
  grants: ReadonlyArray<AgentTaskGrant>,
  threadId: ThreadId,
  mode: RuntimeMode | null,
): ReadonlyArray<AgentTaskGrant> => {
  const others = grants.filter((grant) => grant.threadId !== threadId);
  return mode === null ? others : [...others, { threadId, mode }].slice(-KEPT);
};
