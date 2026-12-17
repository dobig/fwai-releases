// fwai: the page the desktop keeps in a hidden window while every app window is closed.
// It runs only the sync host: no React, no routes, no UI subscriptions.
import { createCloudAccountService } from "@t3tools/client-runtime/relay";

import {
  activateManagedRelayAuthentication,
  deactivateManagedRelayAuthentication,
} from "../../cloud/managedAuth";
import { getFwaiAccountSession } from "../../fwaiAccount/session";
import { startFwaiDesktopSyncHost } from "./desktopSyncHost";

/**
 * Environments reached through fwai Connect need the signed-in account, which the app window
 * attaches from its account shell. Signing in, out or switching accounts happens there, so this
 * page only follows the stored session and leaves cleanup to the window.
 */
function followAccount(): void {
  const account = getFwaiAccountSession();
  if (account === null) return;
  const service = createCloudAccountService({
    deactivate: deactivateManagedRelayAuthentication,
    detach: deactivateManagedRelayAuthentication,
    cleanUp: async () => {},
    activate: ({ accountId }) =>
      activateManagedRelayAuthentication(accountId, () => account.getAccessToken()),
  });
  service.attach({ addListener: (listener) => account.addListener(listener) });
  void account.start();
}

followAccount();
startFwaiDesktopSyncHost();
