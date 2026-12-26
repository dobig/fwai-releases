// fwai: personal agent commands spread into upstream's server environment atoms.
import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export function createFwaiPersonalAgentCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    enablePersonalAgentAutomatically: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:personal-agent:enable-automatically",
      tag: WS_METHODS.personalAgentEnableAutomatically,
    }),
  };
}
