// fwai: `McpSchema.EnabledWhen` for what only the personal agent's window, or a job's owner, is
// offered. Module-level and kept by reference, so the group chat gate and context budgets can tell
// them apart.
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import { McpSchema } from "effect/ai";

import * as McpInvocationContext from "../McpInvocationContext.ts";

const currentScope = () => {
  const fiber = Fiber.getCurrent();
  return fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
};

export const agentWindowOnly = (): boolean => currentScope()?.fwaiAgentWindow === true;

/** The thread that owns an open job of fwai Bot's. */
export const jobOwnerOnly = (): boolean => currentScope()?.fwaiJobOwner === true;

/** The window's Codex session, whose hook calls the tool; no model does. */
export const lookupGateOnly = (): boolean => currentScope()?.fwaiLookupGate === true;

/** Offered to one thread of the owner's by what it is, never to a group chat run or a client. */
export const OWN_THREAD_ONLY: ReadonlySet<unknown> = new Set<unknown>([
  agentWindowOnly,
  jobOwnerOnly,
  lookupGateOnly,
]);

/** For context budgets: a registered tool a thread other than the agent's window may be offered. */
export const offeredOutsideAgentWindow = (entry: {
  readonly annotations: Context.Context<never>;
}) => !OWN_THREAD_ONLY.has(Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen));
