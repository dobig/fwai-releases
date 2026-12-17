// fwai: a computer is named as this client names its local environment, when it knows it.
import type { FwaiEnvironmentLabelLookup } from "@t3tools/client-runtime/state/fwai-local-target";
import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironments } from "../../state/environments";

export function useFwaiEnvironmentLabel(): FwaiEnvironmentLabelLookup {
  const { environments } = useEnvironments();
  const labels = new Map<EnvironmentId, string>(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  return (environmentId) => labels.get(environmentId);
}
