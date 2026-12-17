import type { DesktopBridge } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";

import { APP_BASE_NAME } from "../../branding";

const KEYRING_COPY = {
  missingTitle: ({ appName }: { appName: string }) => msg`${{ appName }} cannot keep your sign-in`,
  missing: ({ appName }: { appName: string }) =>
    msg`This computer has no system keyring, so ${{ appName }} cannot keep your sign-in or connections. Install gnome-keyring (or KWallet), sign out of the desktop and back in, then restart ${{ appName }}.`,
  unavailable: msg("Desktop secure storage is unavailable in this system context."),
};
const appName = () => ({ appName: APP_BASE_NAME });

function isLinuxDesktop(bridge: DesktopBridge | undefined): boolean {
  return bridge?.getClientPlatform() === "linux";
}

/** Why the desktop could not save secrets; on Linux the fix is a system keyring. */
export async function fwaiSecureStorageUnavailableText(
  bridge: DesktopBridge | undefined = window.desktopBridge,
): Promise<string> {
  const m = await getMessages();
  return m(isLinuxDesktop(bridge) ? KEYRING_COPY.missing(appName()) : KEYRING_COPY.unavailable);
}

let missingKeyringNoticeShown = false;

/**
 * After the desktop saves the account session: on Linux without a keyring the session lasts for
 * this run only, so say once how to fix it rather than asking for a sign-in on every launch.
 */
export async function noticeFwaiSessionNotPersisted(
  bridge: DesktopBridge | undefined,
  show: (notice: { readonly title: string; readonly description: string }) => void,
): Promise<void> {
  if (missingKeyringNoticeShown || !isLinuxDesktop(bridge)) return;
  const available = await bridge?.getFwaiSecureStorageAvailable?.().catch(() => true);
  if (available !== false || missingKeyringNoticeShown) return;
  missingKeyringNoticeShown = true;
  const m = await getMessages();
  show({
    title: m(KEYRING_COPY.missingTitle(appName())),
    description: m(KEYRING_COPY.missing(appName())),
  });
}

export function resetFwaiKeyringNoticeForTest(): void {
  missingKeyringNoticeShown = false;
}
