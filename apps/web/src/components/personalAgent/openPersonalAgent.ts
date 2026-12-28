import type { AnyRouter } from "@tanstack/react-router";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { personalAgentWindowAtom } from "~/state/personalAgent";
import { buildThreadRouteParams } from "~/threadRoutes";

/**
 * Opens the agent's conversation, wherever it runs, the old one while the agent is off: tasks it
 * started may still ask there. Without one, the settings that turn it on.
 */
export function openPersonalAgent(router: Pick<AnyRouter, "navigate">): Promise<void> {
  const window = appAtomRegistry.get(personalAgentWindowAtom);
  if (window === null) return router.navigate({ to: "/settings/agent" });
  return router.navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(window),
  });
}
