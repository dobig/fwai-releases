// fwai: `McpSchema.EnabledWhen` for what only the personal agent's window is offered. Module-level
// and kept by reference, so the group chat gate and context budgets can tell it apart.
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import { McpSchema } from "effect/ai";

import * as McpInvocationContext from "../McpInvocationContext.ts";

export const agentWindowOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.fwaiAgentWindow === true;
};

/** For context budgets: a registered tool a thread other than the agent's window may be offered. */
export const offeredOutsideAgentWindow = (entry: {
  readonly annotations: Context.Context<never>;
}) => Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen) !== agentWindowOnly;
