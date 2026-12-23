// fwai: the account's environments for a tool, with this web or desktop client's own account
// session and the commands its Settings Connect switch and Account page run, without dialogs.
import {
  fwaiSessionGrants,
  fwaiEnvironmentConnection,
  readFwaiAccountEnvironments,
} from "@t3tools/client-runtime/fwai/account-environments";
import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  type AtomCommandResult,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { fwaiRefreshCloudLinkState } from "../../cloud/cloudLinkState";
import {
  CONNECT_AUTO_ENABLE_OPT_OUT_STORAGE_KEY,
  ConnectAutoEnableOptOutSchema,
  EMPTY_CONNECT_AUTO_ENABLE_OPT_OUT_STATE,
  withConnectAutoEnableOptOut,
} from "../../cloud/connectAutoEnable";
import { isCloudEnvironmentLinkError } from "../../cloud/linkEnvironment";
import {
  linkEnvironment,
  readLinkState,
  unlinkEnvironment,
  updateEnvironmentPreferences,
} from "../../cloud/linkEnvironmentAtoms";
import { isLinkedToConfiguredRelay } from "../../cloud/linkedRelay";
import {
  deregisterManagedRelayEnvironmentCommand,
  refreshManagedTunnelUsage,
} from "../../cloud/managedRelayState";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPrimaryEnvironmentId } from "../../state/environments";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { environmentSession } from "../../state/session";
import { createWebAccountEnvironmentsClient } from "./accountEnvironmentsClient";

const readCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:fwai:account-environments:read",
  execute: (current: EnvironmentId) => readFwaiAccountEnvironments(current),
});

const valueOf = <A, E>(result: AtomCommandResult<A, E>): A => {
  if (result._tag === "Success") return result.value;
  throw squashAtomCommandFailure(result);
};

const isManagedRelayRequestFailedError = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);

export const webAccountEnvironmentsClient = createWebAccountEnvironmentsClient({
  accountSession: () => {
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    if (!hasCloudPublicConfig() || session === null) return null;
    return {
      accountId: session.accountId,
      readClerkToken: () => Effect.runPromise(session.readClerkToken()),
    };
  },
  read: async (current) => valueOf(await runAtomCommand(appAtomRegistry, readCommand, current)),
  connection: (environmentId) =>
    fwaiEnvironmentConnection(
      appAtomRegistry.get(environmentCatalog.catalogValueAtom),
      environmentId,
    ),
  grants: (environmentId, scopes) =>
    fwaiSessionGrants(appAtomRegistry, environmentSession.sessionStateAtom(environmentId), scopes),
  readLinkState: async (environmentId) =>
    valueOf(await runAtomCommand(appAtomRegistry, readLinkState, { target: { environmentId } })),
  isLinkedToConfiguredRelay: (linkState) => isLinkedToConfiguredRelay(linkState),
  unlinkLocally: async (environmentId, clerkToken) => {
    valueOf(
      await runAtomCommand(appAtomRegistry, unlinkEnvironment, {
        target: { environmentId },
        clerkToken,
      }),
    );
  },
  link: async (environmentId, { clerkToken, managedTunnel }) => {
    valueOf(
      await runAtomCommand(appAtomRegistry, linkEnvironment, {
        target: { environmentId },
        clerkToken,
        mode: managedTunnel ? "managed" : "publish_only",
        installRelayClientWithoutConfirmation: true,
      }),
    );
  },
  setPublishAgentActivity: async (environmentId, publishAgentActivity) => {
    valueOf(
      await runAtomCommand(appAtomRegistry, updateEnvironmentPreferences, {
        target: { environmentId },
        publishAgentActivity,
      }),
    );
  },
  deregister: async (accountId, environmentId) => {
    valueOf(
      await runAtomCommand(appAtomRegistry, deregisterManagedRelayEnvironmentCommand, {
        accountId,
        environmentId,
      }),
    );
  },
  tunnelLimit: (cause) => {
    const relayCause = isCloudEnvironmentLinkError(cause) ? cause.cause : undefined;
    return isManagedRelayRequestFailedError(relayCause) &&
      relayCause.relayError?._tag === "RelayEnvironmentLinkLimitExceededError"
      ? relayCause.relayError.maxTunnels
      : null;
  },
  primaryEnvironmentId: readPrimaryEnvironmentId,
  setAutoEnableOptOut: (accountId, optedOut) =>
    writeLocalStorageValue(
      CONNECT_AUTO_ENABLE_OPT_OUT_STORAGE_KEY,
      (current) => withConnectAutoEnableOptOut(current, accountId, optedOut),
      EMPTY_CONNECT_AUTO_ENABLE_OPT_OUT_STATE,
      ConnectAutoEnableOptOutSchema,
    ),
  refreshCaches: async ({ target, discovery }) => {
    refreshManagedTunnelUsage();
    fwaiRefreshCloudLinkState({ environmentId: target });
    if (discovery) {
      await runAtomCommand(
        appAtomRegistry,
        relayEnvironmentDiscovery.refreshAfterMutation,
        undefined,
      );
    }
  },
  reportFailure: (error) => console.error("[fwai] account environment change failed", error),
});
