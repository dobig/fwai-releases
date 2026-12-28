import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { type AgentFigurePreferences, DEFAULT_AGENT_FIGURE } from "./agentFigureStored";

export function useAgentFigurePreferences() {
  const stored = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(stored);
  const preferences = loaded
    ? (stored.value.fwaiAgentFigure ?? DEFAULT_AGENT_FIGURE)
    : DEFAULT_AGENT_FIGURE;
  return {
    ...preferences,
    loaded,
    change: (patch: Partial<AgentFigurePreferences>) =>
      void save({ fwaiAgentFigure: { ...preferences, ...patch } }),
  };
}
