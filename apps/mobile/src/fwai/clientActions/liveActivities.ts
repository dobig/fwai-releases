// fwai: the AI's Live Activities switch on this phone: the same flow as Settings > Notifications
// (save the choice, update each environment's relay link, link one that needs it), without its
// dialogs. A permission prompt is the person's: Android without notification permission refuses.
import { AuthRelayConfigureScope, AuthRelayWriteScope } from "@t3tools/contracts";
import { Cause, Exit, Schema } from "effect";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import { supportsAgentAwarenessPush } from "../../features/agent-awareness/capabilities";
import {
  LiveActivityEnvironmentUpdateError,
  setLiveActivityUpdatesEnabled,
} from "../../features/agent-awareness/liveActivityPreferences";
import { getFwaiAccessToken } from "../../features/cloud/fwaiAccount";
import { refreshManagedRelayEnvironments } from "../../features/cloud/managedRelayState";
import { hasCloudPublicConfig } from "../../features/cloud/publicConfig";
import {
  canManageConnect,
  linkEnvironmentWithPreference,
  saveLocalPreference,
  updateEnvironmentPreference,
} from "../../features/settings/SettingsNotificationsRouteScreen";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { savedConnectionsByIdAtom } from "../../state/use-remote-environment-registry";

/** Turns Live Activity updates on or off as the Settings switch does; throws why it could not. */
export async function setFwaiLiveActivities(
  enabled: boolean,
  previousEnabled: boolean,
): Promise<void> {
  if (!hasCloudPublicConfig() || !supportsAgentAwarenessPush()) {
    throw new Error("This phone's build cannot show agent activity updates.");
  }
  if (enabled && Platform.OS === "android") {
    const permission = await Notifications.getPermissionsAsync();
    if (!permission.granted) {
      throw new Error(
        "This phone has not allowed fwai's notifications; ask the user to allow them, then try again.",
      );
    }
  }
  const token = await getFwaiAccessToken();
  if (enabled && token === null) {
    throw new Error("This phone is not signed in to fwai; ask the user to sign in first.");
  }
  const exit = await runtime.runPromiseExit(
    setLiveActivityUpdatesEnabled({
      updateEnvironment: updateEnvironmentPreference,
      linkEnvironment: linkEnvironmentWithPreference,
      saveLocalPreference,
      canConfigureEnvironment: (id) =>
        canManageConnect(id, AuthRelayConfigureScope) && canManageConnect(id, AuthRelayWriteScope),
      canUpdateEnvironment: (id) => canManageConnect(id, AuthRelayWriteScope),
      enabled,
      previousEnabled,
      clerkToken: token,
      connections: Object.values(appAtomRegistry.get(savedConnectionsByIdAtom)),
    }),
  );
  if (Exit.isSuccess(exit)) {
    refreshManagedRelayEnvironments();
    return;
  }
  const error = Cause.squash(exit.cause);
  if (isEnvironmentUpdateError(error)) {
    refreshManagedRelayEnvironments();
    throw new Error(
      `The phone's setting was not saved; it was applied only to: ${error.updatedEnvironments.join(", ")}.`,
    );
  }
  throw error instanceof Error ? error : new Error("Could not change agent activity updates.");
}

const isEnvironmentUpdateError = Schema.is(LiveActivityEnvironmentUpdateError);
