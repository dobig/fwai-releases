import { fwaiListInteractingAtom } from "@t3tools/client-runtime/state/shell";

import { appAtomRegistry } from "../state/atom-registry";

/** Thread lists hold server reorders while the user drags or scrolls them. */
export function fwaiSetListInteracting(interacting: boolean): void {
  appAtomRegistry.set(fwaiListInteractingAtom, interacting);
}
