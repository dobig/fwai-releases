import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { buildThreadRouteParams } from "~/threadRoutes";
import { AGENT_PATH } from "../../fwai/agentTab/agentHome";
import { agentStateAtom } from "../../fwai/agentTab/agentTabState";

/** Opens the agent's thread, wherever it runs; without an agent, the Agent tab's page. */
export function openPersonalAgent(router: Pick<AnyRouter, "navigate">): Promise<void> {
  const agent = appAtomRegistry.get(agentStateAtom).agent;
  if (agent === null) return router.navigate({ to: AGENT_PATH });
  return router.navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(scopeThreadRef(agent.environmentId, agent.threadId)),
  });
}
