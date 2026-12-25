import {
  approveFwaiDeviceCode,
  type FwaiGatewayClientOptions,
  hasFwaiGatewayQuota,
} from "@t3tools/client-runtime/fwai-gateway";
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
import { AppState } from "react-native";
import { useSyncExternalStore } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { fwaiAccountSession } from "../../features/cloud/fwaiAccount";
import { resolveCloudPublicConfig } from "../../features/cloud/publicConfig";
import { fwaiGatewayClientOptions } from "../../features/cloud/useFwaiGatewayRouting";
import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { serverEnvironment } from "../../state/server";

let controller: FwaiCloudEnvironmentController | null = null;

/** The phone's cloud environment switch; null without a control plane or an account. */
export function getFwaiCloudEnvironmentController(
  options: FwaiGatewayClientOptions | null = fwaiGatewayClientOptions(),
): FwaiCloudEnvironmentController | null {
  if (controller !== null) return controller;
  const cloudUrl = resolveCloudPublicConfig().fwai.cloudUrl;
  const session = fwaiAccountSession;
  if (cloudUrl === null || options === null || session === null) return null;
  const approve = (userCode: string) => approveFwaiDeviceCode(options, userCode);
  controller = createFwaiCloudEnvironmentController({
    api: makeFwaiCloudEnvironmentApi({
      cloudUrl,
      gateway: options.gateway,
      httpClient: options.httpClient,
    }),
    getAccessToken: options.getAccessToken,
    approveDeviceCode: approve,
    client: createFwaiCloudEnvironmentClientHooks({
      registry: appAtomRegistry,
      catalogValueAtom: environmentCatalog.catalogValueAtom,
      register: environmentCatalog.register,
      remove: environmentCatalog.remove,
      discoveryStateAtom: relayEnvironmentDiscovery.stateValueAtom,
      refreshDiscovery: relayEnvironmentDiscovery.refresh,
      connectedEnvironmentIdsAtom,
      settingsValueAtom: serverEnvironment.settingsValueAtom,
      gatewayConnect: serverEnvironment.fwaiGatewayConnect,
      updateSettings: serverEnvironment.updateSettings,
      approveDeviceCode: approve,
      hasGatewayQuota: () => hasFwaiGatewayQuota(options),
    }),
  });
  // A new account must not see the previous one's environment.
  session.subscribe(() => {
    if (session.getState().status !== "signedIn") controller?.reset();
  });
  // A switch flipped elsewhere (another device, an agent) shows when the app comes back.
  AppState.addEventListener("change", (appState) => {
    if (appState === "active") refreshFwaiCloudEnvironmentOnReturn(controller);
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

/** The stopped cloud environment, which the T3 Connect list leaves out. */
export function useHiddenFwaiCloudEnvironmentId(): string | null {
  return hiddenFwaiCloudEnvironmentId(
    useFwaiCloudEnvironmentState(getFwaiCloudEnvironmentController()),
  );
}
