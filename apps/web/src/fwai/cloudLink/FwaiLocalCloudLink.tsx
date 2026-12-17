// fwai: the desktop's side of its local server's link to the account's cloud environment.
import { RegistryContext } from "@effect/atom-react";
import { createFwaiLocalDeviceApprover } from "@t3tools/client-runtime/state/fwai-local-device-approver";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";
import { useContext, useEffect } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { approveFwaiDeviceCode, getFwaiAccountSession } from "../../fwaiAccount/session";
import { I18nProvider } from "../../i18n/I18nProvider";
import { FwaiLocalExecRunningNotice } from "../localExec/FwaiLocalExecRunningNotice";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { authEnvironment } from "../../state/auth";
import { readPrimaryEnvironmentId, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

const QUIET = { reportFailure: false, reportDefect: false } as const;

const approveLocalDevice = createFwaiLocalDeviceApprover({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  approve: async (environmentId, pairingLinkId) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.approveConnectDevice,
      { environmentId, input: { pairingLinkId } },
      QUIET,
    );
    if (result._tag === "Failure") throw new Error("Could not approve this computer.");
  },
});

/** Set at sign-out while routing was on, so the next account signs the local server back in. */
const REAUTHORIZE_KEY = "fwai.localGateway.reauthorize";
const readReauthorize = () => {
  try {
    return window.localStorage.getItem(REAUTHORIZE_KEY) === "1";
  } catch {
    return false;
  }
};
const writeReauthorize = (value: boolean) => {
  try {
    if (value) window.localStorage.setItem(REAUTHORIZE_KEY, "1");
    else window.localStorage.removeItem(REAUTHORIZE_KEY);
  } catch {
    // Without storage the next account turns routing on by hand.
  }
};

/**
 * Signing the desktop out of fwai also ends its local server's gateway session: the server
 * logs that session out itself (the account sign-out does not revoke it) and its cloud link
 * stops. Lives as long as the app, since signing out unmounts the account's views.
 */
let watchingSignOut = false;
function watchDesktopSignOut(): void {
  const session = getFwaiAccountSession();
  if (watchingSignOut || session === null) return;
  watchingSignOut = true;
  let signedIn = session.getState().status === "signedIn";
  session.subscribe(() => {
    const now = session.getState().status === "signedIn";
    const signedOut = signedIn && session.getState().status === "signedOut";
    signedIn = now;
    const environmentId = readPrimaryEnvironmentId();
    if (!signedOut || environmentId === null) return;
    writeReauthorize(
      appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))
        ?.fwaiGatewayEnabled === true,
    );
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.fwaiGatewayDisconnect,
      { environmentId, input: {} },
      QUIET,
    );
  });
}

const switching = new Set<EnvironmentId>();

/** Signs the local server's gateway session out of the old account and into this one. */
async function switchGatewayAccount(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  routing: boolean,
): Promise<void> {
  if (switching.has(environmentId)) return;
  switching.add(environmentId);
  try {
    const request = { environmentId, input: {} };
    await runAtomCommand(registry, serverEnvironment.fwaiGatewayDisconnect, request, QUIET);
    if (!routing) return;
    const connected = await runAtomCommand(
      registry,
      serverEnvironment.fwaiGatewayConnect,
      request,
      QUIET,
    );
    if (connected._tag === "Failure") return;
    // The server turns routing back on once this approval gives it a token.
    await approveFwaiDeviceCode(connected.value.userCode);
  } catch (cause) {
    console.warn("fwai: could not move the local environment to this account.", cause);
  } finally {
    switching.delete(environmentId);
  }
}

/** Desktop only: keeps the local server's gateway session on this account and approves its link. */
export function FwaiLocalCloudLink({ username }: { readonly username: string }) {
  const environmentId = usePrimaryEnvironmentId();
  if (typeof window === "undefined" || !window.desktopBridge || environmentId === null) return null;
  // Mounted by FwaiAccountShell, above AppRoot's I18nProvider; LocalLink's environment queries
  // read the translation catalog (gt-react's useMessages) and throw outside one, blanking the app.
  return (
    <I18nProvider>
      <LocalLink key={environmentId} environmentId={environmentId} username={username} />
    </I18nProvider>
  );
}

function LocalLink({
  environmentId,
  username,
}: {
  readonly environmentId: EnvironmentId;
  readonly username: string;
}) {
  const registry = useContext(RegistryContext);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const routing = useEnvironmentSettings(environmentId, (settings) => settings.fwaiGatewayEnabled);
  const gateway = useEnvironmentQuery(
    canManage ? serverEnvironment.fwaiGatewayState({ environmentId, input: {} }) : null,
  ).data;
  const otherAccount =
    gateway?.status === "connected" && gateway.username !== null && gateway.username !== username;
  const signInAgain = gateway?.status === "signed-out" && readReauthorize();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the local server's link state to approve it in the cloud environment
  useEffect(() => {
    watchDesktopSignOut();
    return approveLocalDevice(environmentId);
  }, [environmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the local server still holds the previous account's gateway session; the server is the source of truth
  useEffect(() => {
    if (otherAccount) void switchGatewayAccount(registry, environmentId, routing);
    else if (signInAgain) {
      writeReauthorize(false);
      void switchGatewayAccount(registry, environmentId, true);
    }
  }, [environmentId, otherAccount, registry, routing, signInAgain]);

  return <FwaiLocalExecRunningNotice environmentId={environmentId} />;
}
