// fwai: the Agent tab's atoms for web and desktop (dobig/fwai_code#757). A dev build with the
// Agent tab fixture on reads the fixture's agent and lineage instead (agentTabFixture.ts).
import { createAgentTabAtoms } from "@t3tools/client-runtime/fwai/agent-tab/agentTabAtoms";
import type { AgentEnvironmentRecord, AgentRequest, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { personalAgent } from "../../state/personalAgent";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells, threadFamilies } from "../../state/threads";
import { fwaiConfirmCards } from "../confirmCards/confirmCardsState";
import {
  AGENT_FIXTURE_ON,
  fixtureAgentStateAtom,
  fixtureChildInputsAtom,
  fixtureConfirmCardsAtom,
  fixtureShellsAtom,
} from "./agentTabFixture";

export interface AgentTabAgentState {
  readonly agent: AgentEnvironmentRecord | null;
  readonly inbox: ReadonlyArray<AgentRequest>;
  readonly loaded: boolean;
  /** The last read failed; what it read before still stands. */
  readonly failed: boolean;
}

const FIXTURE_ON = import.meta.env.DEV && AGENT_FIXTURE_ON;

const shellsAtom = FIXTURE_ON
  ? fixtureShellsAtom(environmentThreadShells.threadShellsAtom)
  : environmentThreadShells.threadShellsAtom;

/** The relay's word on the signed-in account's agent, as the Agent tab reads it. */
export const agentStateAtom: Atom.Atom<AgentTabAgentState> = FIXTURE_ON
  ? fixtureAgentStateAtom(shellsAtom)
  : Atom.make((get) => {
      const state = get(personalAgent.stateValueAtom);
      return {
        agent: state.agent,
        inbox: state.inbox,
        loaded: state.loaded,
        failed: state.error._tag === "Some",
      };
    }).pipe(Atom.withLabel("agent-tab:agent-state"));

/** The environment's confirm cards, as `useFwaiConfirmCards` reads them: none when shared. */
const confirmCardsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    if (get(isSharedEnvironmentAtom(environmentId))) return [];
    const result = get(fwaiConfirmCards.cards({ environmentId, input: {} }));
    return AsyncResult.isSuccess(result) ? result.value : [];
  }).pipe(Atom.withLabel("agent-tab:environment-confirm-cards")),
);

export const agentTab = createAgentTabAtoms({
  agentStateAtom,
  threadShellsAtom: shellsAtom,
  childThreadInputsAtom: FIXTURE_ON
    ? fixtureChildInputsAtom(shellsAtom)
    : environmentThreadShells.childThreadInputsAtom,
  confirmCardsAtom: FIXTURE_ON ? fixtureConfirmCardsAtom(shellsAtom) : confirmCardsAtom,
  projectsAtom: environmentProjects.projectsAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
  mountThreadFamilyAtom: (ref) =>
    threadFamilies.mountAtom(ref.environmentId, ref.threadId, "fwai-agent-tab"),
});

/** The fwai account as the Agent tab needs it; codes still owed count as signed out. */
export function useAgentTabAccount(): "loading" | "signedIn" | "signedOut" {
  const account = useFwaiAccount();
  if (FIXTURE_ON) return "signedIn";
  return account.status === "loading" || account.status === "signedIn"
    ? account.status
    : "signedOut";
}
