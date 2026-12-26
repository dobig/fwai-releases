// fwai: the desktop's side of its local server's link to the account's cloud environment.
import { createFwaiLocalDeviceApprover } from "@t3tools/client-runtime/state/fwai-local-device-approver";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { getFwaiAccountSession } from "../../fwaiAccount/session";
import { I18nProvider } from "../../i18n/I18nProvider";
import { FwaiLocalExecRunningNotice } from "../localExec/FwaiLocalExecRunningNotice";
import { appAtomRegistry, subscribeAtomChanges } from "../../rpc/atomRegistry";
import { authEnvironment } from "../../state/auth";
import { readPrimaryEnvironmentId, usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  disconnectLocalGateway,
  gatewayStateAtom,
  localGatewayCommands,
  readAccountQuota,
  readLocalGateway,
  signedInAccountId,
  writeLocalGatewayReauthorize,
} from "./localGateway";
import { coalesced } from "../generalMode/oneAtATime";
import { endGatewayAtSignOut, moveGatewayAccount } from "./moveGatewayAccount";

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
    void endGatewayAtSignOut({
      environmentId,
      isCurrent: () => signedInAccountId() === null,
      read: () => readLocalGateway(environmentId),
      setReauthorizing: writeLocalGatewayReauthorize,
      commands: { disconnect: () => disconnectLocalGateway(environmentId) },
    });
  });
}

/** Desktop only: keeps the local server's gateway session on this account and approves its link. */
export function FwaiLocalCloudLink({
  accountId,
  username,
}: {
  readonly accountId: string;
  readonly username: string;
}) {
  const environmentId = usePrimaryEnvironmentId();
  if (typeof window === "undefined" || !window.desktopBridge || environmentId === null) return null;
  // Mounted by FwaiAccountShell, above AppRoot's I18nProvider; LocalLink's environment queries
  // read the translation catalog (gt-react's useMessages) and throw outside one, blanking the app.
  return (
    <I18nProvider>
      <LocalLink
        key={environmentId}
        environmentId={environmentId}
        accountId={accountId}
        username={username}
      />
    </I18nProvider>
  );
}

function LocalLink({
  environmentId,
  accountId,
  username,
}: {
  readonly environmentId: EnvironmentId;
  readonly accountId: string;
  readonly username: string;
}) {
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the local server's link state to approve it in the cloud environment
  useEffect(() => {
    watchDesktopSignOut();
    return approveLocalDevice(environmentId);
  }, [environmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the local server may still hold the previous account's gateway session; the server is the source of truth
  useEffect(() => {
    if (!canManage) return;
    let stopped = false;
    const move = coalesced(
      () =>
        moveGatewayAccount({
          environmentId,
          accountId,
          username,
          isCurrent: () => !stopped && signedInAccountId() === accountId,
          read: () => readLocalGateway(environmentId),
          setReauthorizing: writeLocalGatewayReauthorize,
          readQuota: () => readAccountQuota(accountId),
          commands: localGatewayCommands(environmentId, accountId),
        }),
      () => stopped,
    );
    const stops = [
      subscribeAtomChanges(gatewayStateAtom(environmentId), move),
      subscribeAtomChanges(serverEnvironment.settingsValueAtom(environmentId), move),
    ];
    // Quota that could not be read is read again once the app is back in front or online.
    window.addEventListener("focus", move);
    window.addEventListener("online", move);
    move();
    return () => {
      stopped = true;
      for (const stop of stops) stop();
      window.removeEventListener("focus", move);
      window.removeEventListener("online", move);
    };
  }, [accountId, canManage, environmentId, username]);

  return <FwaiLocalExecRunningNotice environmentId={environmentId} />;
}
