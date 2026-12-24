// fwai: "Use Agent as home page" (dobig/fwai_code#757). A per-device choice, off by default, that
// only replaces a launch at `/`: links, notifications, reloads of another page and picking
// Threads later are left alone.
import { createAgentHomeLaunch } from "@t3tools/client-runtime/fwai/agent-tab/agentTab";
import type { AnyRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, useLocalStorage } from "../../hooks/useLocalStorage";

export const AGENT_HOME_KEY = "t3code:fwai-agent-home:v1";

/** The Agent tab's own page: the agent's window when it runs, else how to turn it on. */
export const AGENT_PATH = "/agent";

export function useAgentHomeSwitch() {
  return useLocalStorage(AGENT_HOME_KEY, false, Schema.Boolean);
}

let launch = createAgentHomeLaunch(null);

/**
 * Called once with the router, before the first route renders. With the switch off the launch is
 * Threads' from the start, so turning it on later (here or in another tab) never redirects.
 */
export function startFwaiAgentHome(router: AnyRouter): () => void {
  launch = createAgentHomeLaunch(router.state.location.pathname);
  if (getLocalStorageItem(AGENT_HOME_KEY, Schema.Boolean) !== true) launch.settle("threads");
  return router.subscribe("onResolved", (event) => launch.visited(event.toLocation.pathname));
}

export const agentHomeLaunch = {
  pending: () => launch.pending(),
  settle: (decision: "agent" | "threads") => launch.settle(decision),
};

/**
 * With the home page on, this launch at `/` is the home page's to decide, so upstream's other
 * startup navigation from `/` (the CLI's bootstrap thread) leaves it alone.
 */
export function agentHomeHoldsLaunch(): boolean {
  return launch.held() && getLocalStorageItem(AGENT_HOME_KEY, Schema.Boolean) === true;
}
