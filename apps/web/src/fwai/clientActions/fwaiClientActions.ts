// fwai: web and desktop serve client actions on each of their own environments, so the tools of a
// run this client's message started can use it (and only that run's tools reach it).
import {
  type FwaiClientActionHandler,
  fwaiClientInfoOutcome,
  runFwaiGroupAiClientAction,
  startFwaiClientActionsHost,
} from "@t3tools/client-runtime/state/fwai-client-actions";
import { runFwaiAccountEnvironmentsClientAction } from "@t3tools/client-runtime/fwai/account-environments";
import { runFwaiCloudEnvironmentClientAction } from "@t3tools/client-runtime/fwai-cloud-environment";
import { runFwaiGatewayAccountClientAction } from "@t3tools/client-runtime/fwai-gateway";
import { runFwaiClientConnectionsAction } from "@t3tools/client-runtime/state/fwai-client-connections";
import {
  createFwaiRelayClientActions,
  runFwaiRelayPersonalAgentClientAction,
  runFwaiRelaySharingClientAction,
} from "@t3tools/client-runtime/state/fwai-relay-client-actions";
import {
  fwaiThreadCopyTargets,
  runFwaiThreadCopyClientAction,
} from "@t3tools/client-runtime/state/fwai-thread-copy";
import { fwaiChatClientActionOutcome } from "@t3tools/client-runtime/state/chat";
import { chatInviteUrl } from "@t3tools/shared/threadInvites";
import { type FwaiClientActionServeInput, resolveBrowserProfiles } from "@t3tools/contracts";

import { APP_VERSION } from "../../branding";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { isElectron } from "../../env";
import { configuredHostedAppUrl } from "../../hostedPairing";
import { getClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { applyFwaiClientPreferenceValues } from "../clientPreferences/fwaiClientPreferences";
import { approveFwaiDeviceCode, gatewayClientOptions } from "../../fwaiAccount/session";
import { getFwaiCloudEnvironmentController } from "../cloudEnvironment/cloudEnvironmentController";
import { webAccountEnvironmentsClient } from "./accountEnvironments";
import { webClientConnectionsPorts } from "./clientConnections";
import {
  currentDesktopBridge,
  runFwaiDesktopAppAction,
  runFwaiDesktopBrowserAction,
} from "./desktopApp";
import { personalAgent } from "../../state/personalAgent";
import { chat } from "../../state/chat";
import { sharedThreads } from "../../state/sharing";
import { runFwaiConnectLink } from "./connectLink";
import { runFwaiProviderSignIn } from "./providerSignIn";
import { fwaiThreadCopyClient } from "./threadCopy";

const identity: FwaiClientActionServeInput = {
  surface: isElectron ? "desktop" : "web",
  ...(APP_VERSION === "" ? {} : { appVersion: APP_VERSION }),
};

const browserProfileIds = () =>
  resolveBrowserProfiles(getClientSettings().browserProfiles).map((profile) => profile.id);
const relay = createFwaiRelayClientActions({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  sharedThreads,
  personalAgent,
});

const handle: FwaiClientActionHandler = async (request, environmentId) => {
  switch (request.request.action) {
    case "info":
      return fwaiClientInfoOutcome(identity);
    case "client_preferences": {
      const { action: _action, ...values } = request.request;
      const { report, rejected } = await applyFwaiClientPreferenceValues(values);
      return { type: "ok", result: { action: "client_preferences", report, rejected } };
    }
    case "cloud_environment":
      return runFwaiCloudEnvironmentClientAction(
        getFwaiCloudEnvironmentController(),
        request.request.operation,
        { stopsThisEnvironment: request.request.stopsThisEnvironment === true },
      );
    case "provider_sign_in":
      return runFwaiProviderSignIn(environmentId, request.request);
    case "gateway_device_code":
      // As Settings' fwai Gateway switch: this app's account approves the environment's sign-in.
      await approveFwaiDeviceCode(request.request.userCode);
      return { type: "ok", result: { action: "gateway_device_code", approved: true } };
    case "gateway_account":
      return runFwaiGatewayAccountClientAction(gatewayClientOptions(), request.request);
    case "desktop_app":
      return runFwaiDesktopAppAction(currentDesktopBridge(), request.request);
    case "desktop_browser":
      return runFwaiDesktopBrowserAction(
        currentDesktopBridge(),
        browserProfileIds,
        request.request,
        environmentId,
      );
    case "client_connections":
      return runFwaiClientConnectionsAction(
        webClientConnectionsPorts(),
        request.request,
        environmentId,
      );
    case "relay_sharing":
      return runFwaiRelaySharingClientAction(relay, request.request);
    case "relay_personal_agent":
      return runFwaiRelayPersonalAgentClientAction(relay, request.request);
    case "connect_link":
      return runFwaiConnectLink(environmentId, request.request.operation);
    case "thread_copy_targets":
      return {
        type: "ok",
        result: {
          action: "thread_copy_targets",
          targets: fwaiThreadCopyTargets(
            fwaiThreadCopyClient,
            environmentId,
            request.request.sourceProjectId,
          ),
        },
      };
    case "thread_copy": {
      const { action: _action, ...copy } = request.request;
      return runFwaiThreadCopyClientAction(fwaiThreadCopyClient, environmentId, copy);
    }
    case "chat":
      // As the chat screens: this app's account, its history and its group link addresses.
      return fwaiChatClientActionOutcome({
        runtime: connectionAtomRuntime,
        registry: appAtomRegistry,
        request: request.request.chat,
        options: { inviteUrl: (token) => chatInviteUrl(configuredHostedAppUrl(), token) },
      });
    case "account_environments":
      return runFwaiAccountEnvironmentsClientAction(
        webAccountEnvironmentsClient,
        request.request,
        environmentId,
      );
    case "group_ai":
      return runFwaiGroupAiClientAction(
        { registry: appAtomRegistry, runtime: connectionAtomRuntime },
        request.request.operation,
      );
  }
};

export function startFwaiClientActions(): () => void {
  return startFwaiClientActionsHost({
    runtime: connectionAtomRuntime,
    registry: appAtomRegistry,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    identity,
    accountAtom: chat.accountIdAtom,
    handle,
  });
}
