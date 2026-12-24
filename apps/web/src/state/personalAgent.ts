import {
  createPersonalAgentAtoms,
  createPersonalAgentChildQuestionsAtom,
} from "@t3tools/client-runtime/state/personal-agent";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

/** The personal agent inbox and sent requests (#22), read from the relay. */
export const personalAgent: ReturnType<typeof createPersonalAgentAtoms> =
  createPersonalAgentAtoms(connectionAtomRuntime);

/** The questions the agent's tasks ask, shown in the agent's window. */
export const personalAgentChildQuestionsAtom = createPersonalAgentChildQuestionsAtom({
  agentThreadAtom: Atom.make((get) => get(personalAgent.stateValueAtom).agent),
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
