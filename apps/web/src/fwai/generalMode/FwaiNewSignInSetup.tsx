// fwai: in general mode a new sign-in turns the fwai Gateway on for the user's own environment.
import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { isElectron } from "../../env";
import { I18nProvider } from "../../i18n/I18nProvider";
import { subscribeAtomChanges } from "../../rpc/atomRegistry";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import {
  gatewayStateAtom,
  localGatewayCommands,
  readAccountQuota,
  readLocalGateway,
  signedInAccountId,
} from "../cloudLink/localGateway";
import { advanceAutoGateway } from "./autoGateway";
import { useNewSignInPending } from "./generalModeSignIn";
import { coalesced } from "./oneAtATime";
import { readProfessionalMode, useProfessionalMode } from "./professionalMode";
import { hasNoLocalEnvironment, useModeChosen } from "./useModeChosen";

interface Account {
  /** The account's gateway user id, the key of its new sign-in. */
  readonly accountId: string;
  readonly username: string;
}

/** Mounted by FwaiAccountShell, so above AppRoot's i18n provider. */
export function FwaiNewSignInSetup(account: Account) {
  return (
    <I18nProvider>
      <NewSignInSetup {...account} />
    </I18nProvider>
  );
}

function NewSignInSetup(account: Account) {
  const { accountId } = account;
  const environmentId = usePrimaryEnvironmentId();
  const modeChosen = useModeChosen();
  const professionalMode = useProfessionalMode();
  const pending = useNewSignInPending("gateway", accountId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the stored sign-in once the saved mode, loaded after the sign-in, turns out professional, or there is no environment to set up
  useEffect(() => {
    const environment = hasNoLocalEnvironment() ? "none" : null;
    void advanceAutoGateway({ accountId, modeChosen, professionalMode, environment });
  }, [accountId, modeChosen, professionalMode]);

  if (!modeChosen || professionalMode || !pending || environmentId === null) return null;
  return <AutoGateway key={environmentId} environmentId={environmentId} {...account} />;
}

function AutoGateway({
  environmentId,
  accountId,
  username,
}: Account & { readonly environmentId: EnvironmentId }) {
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const shared = useAtomValue(isSharedEnvironmentAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  const own = canManage && !shared;
  const none = shared || denied;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- signs the server in once its state arrives after a new account sign-in; the server owns that state
  useEffect(() => {
    let stopped = false;
    const environment = {
      id: environmentId,
      username,
      movesAccounts: isElectron,
      isCurrent: () => !stopped && !readProfessionalMode(),
      read: () => readLocalGateway(environmentId),
      otherAccountSignedIn: () => (signedInAccountId() ?? accountId) !== accountId,
      readQuota: () => readAccountQuota(accountId),
      commands: localGatewayCommands(environmentId, accountId),
    };
    const advance = coalesced(
      () =>
        advanceAutoGateway({
          accountId,
          modeChosen: true,
          professionalMode: readProfessionalMode(),
          environment: none ? "none" : environment,
        }),
      () => stopped,
    );
    if (none) advance();
    if (none || !own) return;
    const stops = [
      subscribeAtomChanges(gatewayStateAtom(environmentId), advance),
      subscribeAtomChanges(serverEnvironment.settingsValueAtom(environmentId), advance),
    ];
    // Quota that could not be read is read again once the app is back in front or online.
    window.addEventListener("focus", advance);
    window.addEventListener("online", advance);
    advance();
    return () => {
      stopped = true;
      for (const stop of stops) stop();
      window.removeEventListener("focus", advance);
      window.removeEventListener("online", advance);
    };
  }, [accountId, environmentId, none, own, username]);

  return null;
}
