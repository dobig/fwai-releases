// fwai: the Automations lane's older pages for the web sidebar (see `createFwaiAutomationPageAtoms`).
import { createFwaiAutomationPageAtoms } from "@t3tools/client-runtime/state/fwai-automation-threads";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "../state/shell";

export const automationPages = createFwaiAutomationPageAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
