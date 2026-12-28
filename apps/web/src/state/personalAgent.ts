import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import { createAgentWorkingAtom } from "@t3tools/client-runtime/fwai/agent-figure";
import { createAgentUnreadAtoms } from "@t3tools/client-runtime/fwai/agent-unread";
import { createPersonalAgentWindowAtom } from "@t3tools/client-runtime/fwai/personal-agent-window";
import { createAgentWorkAtoms } from "@t3tools/client-runtime/fwai/agent-work-requests";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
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
import { isSharedEnvironmentAtom } from "./sharing";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

/** The personal agent inbox and sent requests (#22), read from the relay. */
export const personalAgent: ReturnType<typeof createPersonalAgentAtoms> =
  createPersonalAgentAtoms(connectionAtomRuntime);

const isOwnEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => !get(isSharedEnvironmentAtom(environmentId))),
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

/** The agent is on and this client is connected to the computer it runs on. */
export const personalAgentReachableAtom = Atom.make((get) => {
  const { agent } = get(personalAgent.stateValueAtom);
  return agent !== null && get(isOwnConnectedEnvironmentAtom(agent.environmentId));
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

/** The agent's windows, which no thread list holds, for what must still follow them. */
export const personalAgentWindowShellsAtom = Atom.make((get) =>
  get(environmentThreadShells.threadShellsAtom).filter((thread) =>
    isPersonalAgentWindowThreadId(thread.id),
  ),
).pipe(
  Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
  Atom.withLabel("fwai-personal-agent-window-shells"),
);

type RowThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "lineage" | "delegatedFrom" | "archivedAt"
>;

/** Only what finding a row reads, so a streaming reply in the window changes nothing here. */
export const personalAgentWindowRowsAtom = Atom.make((get): ReadonlyArray<RowThread> =>
  get(personalAgentWindowShellsAtom),
).pipe(
  Atom.withEquality<ReadonlyArray<RowThread>>(
    (left, right) =>
      left.length === right.length &&
      left.every((window, index) => {
        const other = right[index]!;
        return (
          window.id === other.id &&
          window.environmentId === other.environmentId &&
          window.archivedAt === other.archivedAt
        );
      }),
  ),
  Atom.withLabel("fwai-personal-agent-window-rows"),
);
