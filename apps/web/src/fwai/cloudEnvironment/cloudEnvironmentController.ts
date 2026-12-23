import {
  createFwaiCloudEnvironmentClientHooks,
  createFwaiCloudEnvironmentController,
  type FwaiCloudEnvironmentController,
  type FwaiCloudEnvironmentViewState,
  FWAI_CLOUD_ENVIRONMENT_INITIAL_STATE,
  hiddenFwaiCloudEnvironmentId,
  makeFwaiCloudEnvironmentApi,
} from "@t3tools/client-runtime/fwai-cloud-environment";
import { refreshFwaiCloudEnvironmentOnReturn } from "@t3tools/client-runtime/fwai-cloud-environment";
import { useSyncExternalStore } from "react";

import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { environmentCatalog } from "../../connection/catalog";
import {
  approveFwaiDeviceCode,
  gatewayHttpClient,
  getFwaiAccountSession,
  hasFwaiGatewayQuota,
} from "../../fwaiAccount/session";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { fwaiCloudUrl } from "../fwaiCloud";
import { environmentSummaries } from "../../state/presentation";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { serverEnvironment } from "../../state/server";

let controller: FwaiCloudEnvironmentController | null = null;

/** The app's one switch, or null without a control plane or an account gateway. */
export function getFwaiCloudEnvironmentController(): FwaiCloudEnvironmentController | null {
  if (controller !== null) return controller;
  const cloudUrl = fwaiCloudUrl();
  const { gatewayUrl, gatewayClientId } = resolveCloudPublicConfig();
  const session = getFwaiAccountSession();
  if (cloudUrl === null || gatewayUrl === null || session === null) return null;
  controller = createFwaiCloudEnvironmentController({
    api: makeFwaiCloudEnvironmentApi({
      cloudUrl,
      gateway: { gatewayUrl, clientId: gatewayClientId },
      httpClient: gatewayHttpClient(window.desktopBridge),
    }),
    getAccessToken: () => session.getAccessToken(),
    approveDeviceCode: approveFwaiDeviceCode,
    client: createFwaiCloudEnvironmentClientHooks({
      registry: appAtomRegistry,
      catalogValueAtom: environmentCatalog.catalogValueAtom,
      register: environmentCatalog.register,
      remove: environmentCatalog.remove,
      discoveryStateAtom: relayEnvironmentDiscovery.stateValueAtom,
      refreshDiscovery: relayEnvironmentDiscovery.refresh,
      connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
      settingsValueAtom: serverEnvironment.settingsValueAtom,
      gatewayConnect: serverEnvironment.fwaiGatewayConnect,
      updateSettings: serverEnvironment.updateSettings,
      approveDeviceCode: approveFwaiDeviceCode,
      hasGatewayQuota: hasFwaiGatewayQuota,
    }),
  });
  // A new account must not see the previous one's environment.
  session.subscribe(() => {
    if (session.getState().status !== "signedIn") controller?.reset();
  });
  // A switch flipped elsewhere (another device, an agent) shows when the app comes back.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshFwaiCloudEnvironmentOnReturn(controller);
  });
  return controller;
}

const noSubscribe = () => () => undefined;
const initialState = () => FWAI_CLOUD_ENVIRONMENT_INITIAL_STATE;

export function useFwaiCloudEnvironmentState(
  current: FwaiCloudEnvironmentController | null,
): FwaiCloudEnvironmentViewState {
  return useSyncExternalStore(current?.subscribe ?? noSubscribe, current?.getState ?? initialState);
}

/** The stopped cloud environment, which Connect lists leave out. */
export function useHiddenFwaiCloudEnvironmentId(): string | null {
  return hiddenFwaiCloudEnvironmentId(
    useFwaiCloudEnvironmentState(getFwaiCloudEnvironmentController()),
  );
}
