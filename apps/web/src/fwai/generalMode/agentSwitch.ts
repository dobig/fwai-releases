// fwai: whether an environment has the personal agent, as Settings → Agent shows it in both modes.
import type { EnvironmentId, PersonalAgentState } from "@t3tools/contracts";
import { useState } from "react";

interface AgentHolder {
  readonly environmentId: EnvironmentId;
}

/**
 * The relay says who has the agent, so a move or an off made elsewhere shows at once. What this
 * page switched stands until the relay's next word, and the environment's own answer counts only
 * while the relay's is not loaded.
 */
export function useAgentSwitch<Agent extends AgentHolder>(
  environmentId: EnvironmentId,
  stored: Pick<PersonalAgentState, "enabled" | "relayLinked"> | null,
  relay: { readonly agent: Agent | null; readonly loaded: boolean },
) {
  const runsHere = relay.agent?.environmentId === environmentId;
  const [switched, setSwitched] = useState<{
    readonly enabled: boolean;
    readonly agent: Agent | null;
  } | null>(null);
  if (switched !== null && switched.agent !== relay.agent) setSwitched(null);
  return {
    runsHere,
    enabled:
      switched?.enabled ??
      (relay.loaded || stored?.relayLinked !== true ? runsHere : stored.enabled),
    /** The environment answered a switch while `agent` was the relay's last word. */
    answered: (enabled: boolean, agent: Agent | null) => setSwitched({ enabled, agent }),
  };
}

/** The computer the page shows: the chosen one while it exists, else the one it runs on. */
export function shownComputer(
  own: ReadonlyArray<AgentHolder>,
  selected: EnvironmentId | null,
  agent: AgentHolder | null,
  primary: EnvironmentId | null,
): EnvironmentId | null {
  const existing = (id: EnvironmentId | undefined | null) =>
    own.find((environment) => environment.environmentId === id)?.environmentId;
  return (
    existing(selected) ?? existing(agent?.environmentId) ?? primary ?? own[0]?.environmentId ?? null
  );
}
