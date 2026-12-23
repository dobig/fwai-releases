// fwai: the sign-in a tool asks this web or desktop client for, routed as its Settings routes it:
// a managed Codex's ChatGPT sign-in by that card's rules, every other one by where the server runs.
import {
  type FwaiClientActionAnswer,
  fwaiProviderSignInClientFor,
  runFwaiProviderSignInClientAction,
} from "@t3tools/client-runtime/state/fwai-client-actions";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";

import {
  readChatGptSignInRouting,
  readProviderAuthCallbackMode,
} from "../../components/settings/providerSignInRouting";
import { ensureLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";

export function runFwaiProviderSignIn(
  environmentId: EnvironmentId,
  request: {
    readonly instanceId: ProviderInstanceId;
    readonly managedChatGpt?: boolean;
    readonly methodId?: string;
  },
): Promise<FwaiClientActionAnswer> {
  const managed = request.managedChatGpt === true;
  const callbackMode = managed
    ? readChatGptSignInRouting(environmentId).clientCallback
      ? "client"
      : "server"
    : readProviderAuthCallbackMode(environmentId);
  const desktop = window.desktopBridge;
  const client = fwaiProviderSignInClientFor({
    registry: appAtomRegistry,
    server: serverEnvironment,
    environmentId,
    instanceId: request.instanceId,
    callbackMode,
    // A browser opens a tab only on the person's click; the desktop shell opens one any time.
    ...(desktop === undefined
      ? {}
      : {
          open: async (url: string) => {
            await ensureLocalApi().shell.openExternal(url);
            return true;
          },
        }),
    // Only the managed Codex card catches its callback on this computer, as in Settings.
    ...(managed && desktop?.receiveProviderAuthCallback !== undefined
      ? { receiveCallback: (url: string) => desktop.receiveProviderAuthCallback(url) }
      : {}),
  });
  return runFwaiProviderSignInClientAction(client, request);
}
