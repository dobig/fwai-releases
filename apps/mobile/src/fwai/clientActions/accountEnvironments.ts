// fwai: the account's environments for a tool, with this phone's own account session and the
// commands its Settings > Notifications link and its Account page's Deregister run.
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  fwaiSessionGrants,
  fwaiEnvironmentConnection,
  readFwaiAccountEnvironments,
} from "@t3tools/client-runtime/fwai/account-environments";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  type AtomCommandResult,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { getFwaiAccessToken } from "../../features/cloud/fwaiAccount";
import {
  deregisterManagedRelayEnvironmentCommand,
  refreshManagedRelayEnvironments,
} from "../../features/cloud/managedRelayState";
import { hasCloudPublicConfig } from "../../features/cloud/publicConfig";
import {
  linkEnvironmentWithPreference,
  updateEnvironmentPreference,
} from "../../features/settings/SettingsNotificationsRouteScreen";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { createMobileAccountEnvironmentsClient } from "./accountEnvironmentsClient";

const readCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:fwai:account-environments:read",
  execute: (current: EnvironmentId) => readFwaiAccountEnvironments(current),
});

const valueOf = <A, E>(result: AtomCommandResult<A, E>): A => {
  if (result._tag === "Success") return result.value;
  throw squashAtomCommandFailure(result);
};

export const mobileAccountEnvironmentsClient = createMobileAccountEnvironmentsClient({
  accountSession: () => {
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    return hasCloudPublicConfig() && session !== null ? { accountId: session.accountId } : null;
  },
  read: async (current) => valueOf(await runAtomCommand(appAtomRegistry, readCommand, current)),
  connection: (environmentId) =>
    fwaiEnvironmentConnection(
      appAtomRegistry.get(environmentCatalog.catalogValueAtom),
      environmentId,
    ),
  grants: async (environmentId, scopes) => {
    const policy = appAtomRegistry.get(
      serverEnvironment.configValueAtom(environmentId),
    )?.managedPolicy;
    return (
      managedCapabilityDenial(policy, "connect") === undefined &&
      (await fwaiSessionGrants(
        appAtomRegistry,
        environmentSession.sessionStateAtom(environmentId),
        scopes,
      ))
    );
  },
  clerkToken: getFwaiAccessToken,
  liveActivitiesEnabled: () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    return !AsyncResult.isSuccess(preferences) || preferences.value.liveActivitiesEnabled !== false;
  },
  updatePreference: (environmentId, enabled) =>
    runtime.runPromise(updateEnvironmentPreference(environmentId, enabled)),
  link: (environmentId, input) =>
    runtime.runPromise(linkEnvironmentWithPreference(environmentId, input)),
  deregister: async (accountId, environmentId) => {
    valueOf(
      await runAtomCommand(appAtomRegistry, deregisterManagedRelayEnvironmentCommand, {
        accountId,
        environmentId,
      }),
    );
  },
  refreshCaches: async ({ discovery }) => {
    // The account's environments and its tunnel use, as the Account page refreshes them.
    refreshManagedRelayEnvironments();
    if (discovery) {
      await runAtomCommand(
        appAtomRegistry,
        relayEnvironmentDiscovery.refreshAfterMutation,
        undefined,
      );
    }
  },
  reportFailure: (error) => console.warn("[fwai] account environment change failed", error),
});
