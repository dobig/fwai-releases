// fwai: linking the asking environment to fwai Connect, or unlinking it, as Settings' T3 Connect
// switch does: the same commands, with this app's account, the relay client installed unasked.
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import {
  type AtomCommandResult,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type EnvironmentId,
  type FwaiClientConnectLinkOperation,
} from "@t3tools/contracts";
import type { FwaiClientActionOutcome } from "@t3tools/client-runtime/state/fwai-client-actions";
import * as Effect from "effect/Effect";

import { isLinkedToConfiguredRelay } from "../../cloud/linkedRelay";
import {
  linkEnvironment,
  readLinkState,
  unlinkEnvironment,
  updateEnvironmentPreferences,
} from "../../cloud/linkEnvironmentAtoms";
import { refreshManagedTunnelUsage } from "../../cloud/managedRelayState";
import { cloudChangeReplacesLink } from "../../cloud/t3ConnectState";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { readEnvironmentCanConfigureRelay, readEnvironmentScope } from "../../state/session";
import { fwaiRefreshCloudLinkState } from "../../cloud/cloudLinkState";
import { runFwaiConnectLinkSteps } from "./connectLinkFlow";

const accountToken = createRuntimeCommand(connectionAtomRuntime, {
  label: "fwai-client-actions:connect-token",
  execute: (_input: void) =>
    Effect.flatMap(ClientCapabilities.CloudSession, (session) => session.clerkToken),
});

const settled = async <A, E>(result: Promise<AtomCommandResult<A, E>>): Promise<A> => {
  const answer = await result;
  if (answer._tag === "Success") return answer.value;
  const failure = squashAtomCommandFailure(answer);
  throw failure instanceof Error ? failure : new Error(String(failure));
};

const readState = async (target: { readonly environmentId: EnvironmentId }) => {
  const state = await settled(runAtomCommand(appAtomRegistry, readLinkState, { target }));
  if (state === null) throw new Error("The environment could not report its fwai Connect link.");
  return state;
};

export async function runFwaiConnectLink(
  environmentId: EnvironmentId,
  operation: FwaiClientConnectLinkOperation,
): Promise<FwaiClientActionOutcome> {
  const target = { environmentId };
  const { linked } = await runFwaiConnectLinkSteps(
    {
      canManage: () =>
        readEnvironmentScope(environmentId, AuthRelayReadScope) &&
        readEnvironmentScope(environmentId, AuthRelayWriteScope),
      canConfigure: () => readEnvironmentCanConfigureRelay(environmentId),
      accountToken: async () => {
        const token = await runAtomCommand(appAtomRegistry, accountToken, undefined);
        return token._tag === "Success" ? token.value : null;
      },
      readState: () => readState(target),
      isForeign: (state) => !isLinkedToConfiguredRelay(state),
      needsLink: (state) =>
        cloudChangeReplacesLink(
          state,
          appAtomRegistry
            .get(relayEnvironmentDiscovery.stateValueAtom)
            .environments.get(environmentId)?.environment.endpoint.providerKind,
          { managedTunnel: true, publish: state.publishAgentActivity },
        ),
      unlink: (clerkToken) =>
        settled(runAtomCommand(appAtomRegistry, unlinkEnvironment, { target, clerkToken })),
      link: (clerkToken) =>
        settled(
          runAtomCommand(appAtomRegistry, linkEnvironment, {
            target,
            clerkToken,
            mode: "managed",
            installRelayClientWithoutConfirmation: true,
          }),
        ),
      setPublish: (publishAgentActivity) =>
        settled(
          runAtomCommand(appAtomRegistry, updateEnvironmentPreferences, {
            target,
            publishAgentActivity,
          }),
        ).then(() => undefined),
      refresh: () => {
        fwaiRefreshCloudLinkState(target);
        refreshManagedTunnelUsage();
        void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined);
      },
    },
    operation,
  );
  return { type: "ok", result: { action: "connect_link", linked } };
}
