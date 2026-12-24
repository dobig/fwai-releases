// fwai: confirm cards, one subscription per environment for every screen that shows them.
import { createFwaiConfirmCardAtoms } from "@t3tools/client-runtime/state/fwai-confirm-cards";

import { connectionAtomRuntime } from "../../connection/runtime";

export const fwaiConfirmCards = createFwaiConfirmCardAtoms(connectionAtomRuntime);
