import { RegistryContext } from "@effect/atom-react";
import { syncFwaiEnvironmentAttestation } from "@t3tools/client-runtime/fwai-gateway";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { useContext, useEffect } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { signedInFwaiUserId, useFwaiAccount } from "./fwaiAccount";
import { fwaiGatewayClientOptions } from "./useFwaiGatewayRouting";

// Older environments lack these RPCs; a failure only means no attestation, never an alert.
const QUIET = { reportFailure: false, reportDefect: false } as const;

/**
 * Registers each connected environment's attestation key under the signed-in account
 * (llm_gateway#760). Keyed by account and connection, so it runs again on every reconnect.
 */
export function FwaiAttestationCoordinator() {
  const accountId = signedInFwaiUserId(useFwaiAccount());
  const environments = useWorkspaceEnvironments();
  if (accountId === null) return null;
  return environments
    .filter((environment) => environment.isEnabled && environment.connectionState === "connected")
    .map((environment) => (
      <EnvironmentAttestationSync
        key={`${accountId}:${environment.environmentId}`}
        environmentId={environment.environmentId}
      />
    ));
}

function EnvironmentAttestationSync({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const registry = useContext(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the environment's key with the gateway when it connects
  useEffect(() => {
    const options = fwaiGatewayClientOptions();
    if (!canManage || options === null) return;
    void syncFwaiEnvironmentAttestation(options, {
      registration: async () => {
        const result = await runAtomCommand(
          registry,
          serverEnvironment.fwaiAttestationRegistration,
          { environmentId, input: {} },
          QUIET,
        );
        return result._tag === "Success" ? result.value : null;
      },
      report: async (report) => {
        await runAtomCommand(
          registry,
          serverEnvironment.fwaiAttestationReport,
          { environmentId, input: report },
          QUIET,
        );
      },
    });
  }, [canManage, environmentId, registry]);
  return null;
}
