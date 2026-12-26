// fwai: what this device may do to its own server's gateway session on the account's behalf.
import { type FwaiGatewayQuota, readFwaiGatewayQuota } from "@t3tools/client-runtime/fwai-gateway";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import {
  approveFwaiDeviceCode,
  gatewayClientOptions,
  getFwaiAccountSession,
} from "../../fwaiAccount/session";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { endingGatewaySession, isEndedGatewaySession } from "./endedGatewaySession";

/**
 * Set while routing that was on under one sign-in is still to be restored under the next. It stays
 * until the restore was tried, the server is signed in some other way, the account turns out to have
 * no quota, or the user flips the switch.
 */
const REAUTHORIZE_KEY = "fwai.localGateway.reauthorize";
const readReauthorize = () => {
  try {
    return window.localStorage.getItem(REAUTHORIZE_KEY) === "1";
  } catch {
    return false;
  }
};
export const writeLocalGatewayReauthorize = (value: boolean) => {
  try {
    if (value) window.localStorage.setItem(REAUTHORIZE_KEY, "1");
    else window.localStorage.removeItem(REAUTHORIZE_KEY);
  } catch {
    // Without storage the next account turns routing on by hand.
  }
};

export const signedInAccountId = () => {
  const account = getFwaiAccountSession()?.getState();
  return account?.status === "signedIn" ? account.user.id : null;
};

/** The account's Gateway quota; `unknown` too once another account is signed in. */
export async function readAccountQuota(accountId: string): Promise<FwaiGatewayQuota> {
  const options = gatewayClientOptions();
  if (options === null) return "unknown";
  // Before, not to refresh another account's session; after, not to use its token.
  const ofAccount = async (read: () => Promise<string | null> | undefined) => {
    if (signedInAccountId() !== accountId) return null;
    const token = (await read()) ?? null;
    return signedInAccountId() === accountId ? token : null;
  };
  return readFwaiGatewayQuota({
    ...options,
    getAccessToken: () => ofAccount(options.getAccessToken),
    refreshAccessToken: (staleToken) => ofAccount(() => options.refreshAccessToken?.(staleToken)),
  });
}

export const gatewayStateAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.fwaiGatewayState({ environmentId, input: {} });

export const readGatewayState = (environmentId: EnvironmentId) =>
  AsyncResult.getOrElse(appAtomRegistry.get(gatewayStateAtom(environmentId)), () => null);

/** The values of this moment; `null` until the server sent them. */
export function readLocalGateway(environmentId: EnvironmentId) {
  const state = readGatewayState(environmentId);
  const settings = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
  const reauthorizing = readReauthorize();
  if (isEndedGatewaySession(state)) {
    return { state: { status: "signed-out" } as const, routing: false, reauthorizing };
  }
  return {
    state,
    routing: settings?.fwaiGatewayEnabled ?? null,
    reauthorizing,
  };
}

const QUIET = { reportFailure: false, reportDefect: false } as const;

export const disconnectLocalGateway = (environmentId: EnvironmentId) =>
  endingGatewaySession(
    () => readGatewayState(environmentId),
    () =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.fwaiGatewayDisconnect,
        { environmentId, input: {} },
        QUIET,
      ),
  );

export function localGatewayCommands(environmentId: EnvironmentId, accountId: string) {
  const request = { environmentId, input: {} };
  return {
    connect: () =>
      runAtomCommand(appAtomRegistry, serverEnvironment.fwaiGatewayConnect, request, QUIET),
    disconnect: () => disconnectLocalGateway(environmentId),
    approve: async (userCode: string) => {
      if (signedInAccountId() !== accountId) throw new Error("Signed out of fwai.");
      await approveFwaiDeviceCode(userCode);
    },
    updateSettings: (patch: { readonly fwaiGatewayEnabled: boolean }) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        QUIET,
      ),
  };
}
