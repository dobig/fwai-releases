// fwai: local command cards and their approvals in a cloud environment, and the computers
// its turns may run them on, one set of atoms for every screen.
import { createFwaiLocalExecAtoms } from "@t3tools/client-runtime/state/fwai-local-exec";
import { createFwaiLocalTargetAtoms } from "@t3tools/client-runtime/state/fwai-local-target";

import { connectionAtomRuntime } from "../../connection/runtime";

export const fwaiLocalExec = createFwaiLocalExecAtoms(connectionAtomRuntime);
export const fwaiLocalTarget = createFwaiLocalTargetAtoms(connectionAtomRuntime);
