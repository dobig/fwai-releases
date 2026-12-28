import { createAgentWorkAtoms } from "@t3tools/client-runtime/fwai/agent-work-requests";
import { createAgentWorkingAtom } from "@t3tools/client-runtime/fwai/agent-figure";
import { createAgentUnreadAtoms } from "@t3tools/client-runtime/fwai/agent-unread";
import { createPersonalAgentWindowAtom } from "@t3tools/client-runtime/fwai/personal-agent-window";
import {
  createPersonalAgentAtoms,
  createPersonalAgentChildQuestionsAtom,
} from "@t3tools/client-runtime/state/personal-agent";
import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { fwaiConfirmCards } from "../fwai/confirmCards/confirmCardsState";
import { environmentPresentations } from "./presentation";
import { environmentShell } from "./shell";
import { sharedEnvironmentAtom } from "./sharing";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

/** The personal agent inbox and sent requests (#22), read from the relay. */
export const personalAgent = createPersonalAgentAtoms(connectionAtomRuntime);

const isOwnEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => !get(sharedEnvironmentAtom(environmentId))),
);

const isOwnConnectedEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(isOwnEnvironmentAtom(environmentId)) &&
      get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected",
  ),
);

/** The conversation the agent's row opens: its window, or the one a turned-off agent left. */
export const personalAgentWindowAtom = createPersonalAgentWindowAtom({
  agentAtom: Atom.make((get) => get(personalAgent.stateValueAtom).agent),
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  isOwnEnvironmentAtom: isOwnConnectedEnvironmentAtom,
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
});

/** Whether the agent that is on, a task of its or a colleague's work with it is running. */
export const agentWorkingAtom = createAgentWorkingAtom({
  agentAtom: Atom.make((get) => get(personalAgent.stateValueAtom).agent),
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
});

/** Whether the agent has a reply the user has not seen on any device, or requests that wait. */
export const agentUnread = createAgentUnreadAtoms({
  agentStateAtom: personalAgent.stateValueAtom,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  shellStatusAtom: environmentShell.statusAtom,
});

/** What colleagues' approved work waits on this person for, shown in the agent's window. */
export const agentWork = createAgentWorkAtoms({
  windowAtom: personalAgentWindowAtom,
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  isOwnEnvironmentAtom: isOwnConnectedEnvironmentAtom,
  cardsAtom: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const result = get(fwaiConfirmCards.cards({ environmentId, input: {} }));
      return AsyncResult.isSuccess(result) ? result.value : [];
    }),
  ),
});

export const agentWorkApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: agentWork.threadsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

/** The questions the agent's tasks and colleagues' work ask, shown in the agent's window. */
export const personalAgentChildQuestionsAtom = createPersonalAgentChildQuestionsAtom({
  isOwnEnvironmentAtom,
  childThreadInputsAtom: Atom.family((ref) =>
    Atom.make((get) => [
      ...get(environmentThreadShells.childThreadInputsAtom(ref)),
      ...get(agentWork.threadsAtom(ref)),
    ]),
  ),
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
