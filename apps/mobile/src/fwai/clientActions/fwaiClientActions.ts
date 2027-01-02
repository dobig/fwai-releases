// fwai: the phone serves client actions on each of its own environments, so the tools of a run its
// message started can use it (and only that run's tools reach it).
import {
  type FwaiClientActionHandler,
  fwaiClientInfoOutcome,
  runFwaiGroupAiClientAction,
  fwaiProviderSignInClientFor,
  runFwaiProviderSignInClientAction,
  startFwaiClientActionsHost,
} from "@t3tools/client-runtime/state/fwai-client-actions";
import { runFwaiAccountEnvironmentsClientAction } from "@t3tools/client-runtime/fwai/account-environments";
import { runFwaiCloudEnvironmentClientAction } from "@t3tools/client-runtime/fwai-cloud-environment";
import {
  createFwaiRelayClientActions,
  runFwaiRelayPersonalAgentClientAction,
  runFwaiRelaySharingClientAction,
} from "@t3tools/client-runtime/state/fwai-relay-client-actions";
import {
  approveFwaiDeviceCode,
  runFwaiGatewayAccountClientAction,
} from "@t3tools/client-runtime/fwai-gateway";
import {
  type FwaiClientConnectionsPorts,
  fwaiClientConnectionsPortsFor,
  runFwaiClientConnectionsAction,
} from "@t3tools/client-runtime/state/fwai-client-connections";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  fwaiThreadCopyTargets,
  runFwaiThreadCopyClientAction,
} from "@t3tools/client-runtime/state/fwai-thread-copy";
import { fwaiChatClientActionOutcome } from "@t3tools/client-runtime/state/chat";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { chatInviteUrl } from "@t3tools/shared/threadInvites";
import type { FwaiClientActionServeInput } from "@t3tools/contracts";
import Constants from "expo-constants";

import { environmentCatalog } from "../../connection/catalog";
import { fwaiGatewayClientOptions } from "../../features/cloud/useFwaiGatewayRouting";
import { connectionAtomRuntime } from "../../connection/runtime";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { chat } from "../../state/chat";
import { personalAgent } from "../../state/personalAgent";
import { serverEnvironment } from "../../state/server";
import { mobileAccountEnvironmentsClient } from "./accountEnvironments";
import { sharedThreads } from "../../state/sharing";
import { applyFwaiMobilePreferenceValues } from "./mobilePreferences";
import { getFwaiCloudEnvironmentController } from "../cloudEnvironment/cloudEnvironmentController";
import { fwaiThreadCopyClient } from "./threadCopy";

const appVersion = Constants.expoConfig?.version;
const identity: FwaiClientActionServeInput = {
  surface: "mobile",
  ...(appVersion === undefined || appVersion === "" ? {} : { appVersion }),
};

let connectionsPorts: FwaiClientConnectionsPorts | undefined;

/** The phone's saved environments, changed as its Settings changes them; no SSH here. */
const phoneConnectionsPorts = () =>
  (connectionsPorts ??= fwaiClientConnectionsPortsFor({
    runtime: connectionAtomRuntime,
    registry: appAtomRegistry,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    catalog: environmentCatalog,
    rename: async (environmentId, name) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { environmentName: name } } },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
    serverConfigAtom: serverEnvironment.configValueAtom,
  }));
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
      const { report, rejected } = await applyFwaiMobilePreferenceValues(values);
      return { type: "ok", result: { action: "client_preferences", report, rejected } };
    }
    case "cloud_environment":
      return runFwaiCloudEnvironmentClientAction(
        getFwaiCloudEnvironmentController(),
        request.request.operation,
        { stopsThisEnvironment: request.request.stopsThisEnvironment === true },
      );
    case "provider_sign_in":
      // As Settings > Provider accounts: the server's default callback, the page opened here.
      return runFwaiProviderSignInClientAction(
        fwaiProviderSignInClientFor({
          registry: appAtomRegistry,
          server: serverEnvironment,
          environmentId,
          instanceId: request.request.instanceId,
          open: (url) => tryOpenExternalUrl(url, "provider-auth"),
        }),
        request.request,
      );
    case "gateway_device_code": {
      // As Settings' fwai Gateway switch: this app's account approves the environment's sign-in.
      const options = fwaiGatewayClientOptions();
      if (options === null) throw new Error("This build has no fwai gateway.");
      await approveFwaiDeviceCode(options, request.request.userCode);
      return { type: "ok", result: { action: "gateway_device_code", approved: true } };
    }
    case "gateway_account":
      return runFwaiGatewayAccountClientAction(fwaiGatewayClientOptions(), request.request);
    case "client_connections":
      return runFwaiClientConnectionsAction(
        phoneConnectionsPorts(),
        request.request,
        environmentId,
      );
    case "desktop_app":
    case "desktop_browser":
      // The server sends these only to a desktop app.
      throw new Error("This needs the desktop app.");
    case "relay_sharing":
      return runFwaiRelaySharingClientAction(relay, request.request);
    case "relay_personal_agent":
      return runFwaiRelayPersonalAgentClientAction(relay, request.request);
    case "connect_link":
      // The server asks only web and desktop clients; the phone's Settings cannot unlink.
      throw new Error("Turn fwai Connect on or off from the desktop or web app.");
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
        options: { inviteUrl: (token) => chatInviteUrl(DEFAULT_HOSTED_APP_URL, token) },
      });
    case "account_environments":
      return runFwaiAccountEnvironmentsClientAction(
        mobileAccountEnvironmentsClient,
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

export function installFwaiClientActions(): () => void {
  return startFwaiClientActionsHost({
    runtime: connectionAtomRuntime,
    registry: appAtomRegistry,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    identity,
    accountAtom: chat.accountIdAtom,
    handle,
  });
}
