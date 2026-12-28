// fwai: fwai Bot is on by default: an account that never had one gets it on this computer. It waits
// for what it needs, a provider set up later included, and says nothing when it cannot; the invite
// (fwai/guides) then may.
import { useAtomValue } from "@effect/atom-react";
import { askOtherComputers } from "@t3tools/client-runtime/fwai/guides/fwaiBotComputers";
import { fwaiBotStanding } from "@t3tools/client-runtime/fwai/guides/fwaiBotInvite";
import {
  AuthAccessWriteScope,
  AuthProvidersManageScope,
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef } from "react";

import { useCloudLinkState } from "../../cloud/cloudLinkState";
import {
  CONNECT_AUTO_ENABLE_OPT_OUT_STORAGE_KEY,
  ConnectAutoEnableOptOutSchema,
  EMPTY_CONNECT_AUTO_ENABLE_OPT_OUT_STATE,
} from "../../cloud/connectAutoEnable";
import { useConnectAutoEnableFailed } from "../../cloud/connectAutoEnableFailure";
import { isElectron } from "../../env";
import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { useFwaiGatewayFlip } from "../../fwaiGateway/fwaiGatewaySwitch";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  readEnvironmentProviders,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { fwaiBotComputers, knowsEveryAccountComputer } from "../../state/fwaiBotComputers";
import { personalAgent, personalAgentWindowAtom } from "../../state/personalAgent";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { progressAfter, reportAutomaticAssistant } from "./automaticAssistantProgress";
import { useNewSignInPending } from "./generalModeSignIn";
import { useOpenAssistantAfterSignIn } from "./openAssistantAfterSignIn";
import {
  automaticProviders,
  type GatewayProgress,
  gatewayProgress,
  type LinkProgress,
  linkProgress,
  newSignInAssistantStep,
  providerStanding,
} from "./newSignInAssistantStep";
import { GATEWAY_LOCK, oneAtATime } from "./oneAtATime";
import { settleNewSignInAssistant } from "./settleNewSignInAssistant";
import { hasNoLocalEnvironment, useModeChosen } from "./useModeChosen";

const QUIET = { reportFailure: false, reportDefect: false } as const;

interface Target {
  readonly accountId: string;
  readonly username: string;
  readonly environmentId: EnvironmentId;
  readonly openAssistant: (thread: ScopedThreadRef) => void;
}

export function NewSignInAssistant() {
  const account = useFwaiAccount();
  const environmentId = usePrimaryEnvironmentId();
  const accountId = account.status === "signedIn" ? account.user.id : null;
  const openAssistant = useOpenAssistantAfterSignIn(accountId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the invite that this client has no environment to turn it on in
  useEffect(() => {
    if (accountId === null || !hasNoLocalEnvironment()) return;
    reportAutomaticAssistant(accountId, "never");
  }, [accountId]);

  if (account.status !== "signedIn" || environmentId === null) return null;
  return (
    <AssistantTurnOn
      key={`${account.user.id}:${environmentId}`}
      accountId={account.user.id}
      username={account.user.username}
      environmentId={environmentId}
      openAssistant={openAssistant}
    />
  );
}

function useGatewayProgress({ accountId, username, environmentId }: Target): GatewayProgress {
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  const stepPending = useNewSignInPending("gateway", accountId);
  const flipping = useFwaiGatewayFlip(environmentId) !== null;
  const routing = useEnvironmentSettings(environmentId, (settings) => settings.fwaiGatewayEnabled);
  const state = useEnvironmentQuery(
    canManage ? serverEnvironment.fwaiGatewayState({ environmentId, input: {} }) : null,
  ).data;
  return gatewayProgress({
    denied,
    turningOn: stepPending || flipping,
    state,
    routing,
    username,
  });
}

function useLinkProgress({ accountId, environmentId }: Target): LinkProgress {
  const { data: link } = useCloudLinkState(environmentId);
  const cannotRead = useEnvironmentScopeDenied(environmentId, AuthRelayReadScope);
  const cannotWrite = useEnvironmentScopeDenied(environmentId, AuthRelayWriteScope);
  const cannotConfigure = useEnvironmentScopeDenied(environmentId, AuthRelayConfigureScope);
  const [{ optOutAccounts }] = useLocalStorage(
    CONNECT_AUTO_ENABLE_OPT_OUT_STORAGE_KEY,
    EMPTY_CONNECT_AUTO_ENABLE_OPT_OUT_STATE,
    ConnectAutoEnableOptOutSchema,
  );
  const failed = useConnectAutoEnableFailed(accountId, environmentId);
  if (cannotRead) return "never";
  return linkProgress({
    link,
    accountId,
    linksItself:
      isElectron &&
      !cannotWrite &&
      !cannotConfigure &&
      !optOutAccounts.includes(accountId) &&
      !failed,
  });
}

function AssistantTurnOn(target: Target) {
  const { accountId, environmentId, openAssistant } = target;
  const modeChosen = useModeChosen();
  const shared = useAtomValue(isSharedEnvironmentAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthAccessWriteScope);
  const canTurnOn = useAtomValue(
    serverEnvironment.enablePersonalAgentAutomatically.permissionAtom(environmentId),
  );
  const gatewayOn = useEnvironmentSettings(
    environmentId,
    (settings) => settings.fwaiGatewayEnabled,
  );
  const claudeRouted = useEnvironmentSettings(
    environmentId,
    (settings) => settings.fwaiGatewayClaude,
  );
  const codexRouted = useEnvironmentSettings(
    environmentId,
    (settings) => settings.fwaiGatewayCodex,
  );
  const gateway = useGatewayProgress(target);
  const link = useLinkProgress(target);
  const listed = useEnvironmentProviders().get(environmentId);
  const usable = (providers: NonNullable<typeof listed>) =>
    automaticProviders(providers, gateway, {
      claude: gatewayOn && claudeRouted,
      codex: gatewayOn && codexRouted,
    });
  const getState = useAtomCommand(serverEnvironment.getPersonalAgent, QUIET);
  const enable = useAtomCommand(serverEnvironment.enablePersonalAgentAutomatically, QUIET);
  const refreshRelay = useAtomCommand(personalAgent.refresh, QUIET);

  const relay = useAtomValue(personalAgent.stateValueAtom);
  const hadConversation = useAtomValue(personalAgentWindowAtom) !== null;
  const others = useAtomValue(fwaiBotComputers.othersToAskAtom);

  const standing = listed === undefined ? null : providerStanding(usable(listed));
  const step = newSignInAssistantStep({
    standing: fwaiBotStanding({ state: relay, hadConversation }),
    wasAsked: relay.inbox.length > 0,
    modeChosen,
    othersSettled: others !== null,
    denied: shared || denied,
    canTurnOn,
    gateway,
    link,
    hasProvider: listed === undefined ? null : standing !== null,
  });

  /** Null while waiting; changes when the environment may answer differently than before. */
  const question = step === "wait" ? null : `${step}:${standing}:${others}`;

  // Not per question: turning it on changes how the provider stands, and that attempt still counts.
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an attempt outlives this component, which unmounts at sign-out, and would go on with its last values
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  const readStep = useEffectEvent(() => step);
  const readUsable = useEffectEvent(() => usable(readEnvironmentProviders(environmentId) ?? []));
  const settle = useEffectEvent(async () => {
    // Another window may be turning the Gateway on, which only that window knows.
    await oneAtATime(GATEWAY_LOCK, async () => {});
    return settleNewSignInAssistant({
      accountId,
      isCurrent: () => mounted.current,
      readStep: () => readStep(),
      readProviders: () => readUsable(),
      getState: () => getState({ environmentId, input: {} }),
      askOthers: () =>
        askOtherComputers({
          others: () => appAtomRegistry.get(fwaiBotComputers.othersAtom),
          knowsEvery: knowsEveryAccountComputer,
          getState: (id) => getState({ environmentId: id, input: {} }),
        }),
      enable: async (input) => {
        const result = await enable({ environmentId, input });
        void refreshRelay();
        return result;
      },
      onTurnedOn: ({ threadId }) => {
        if (threadId !== null) openAssistant({ environmentId, threadId });
      },
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment to turn the assistant on once its link, Gateway and a provider are ready; unanswered, again when the app is back in front or online; else again when what it depends on changes
  useEffect(() => {
    reportAutomaticAssistant(accountId, "waiting");
    if (question === null) return;
    let queued = false;
    let settled = false;
    let current = true;
    const attempt = () => {
      if (queued || settled) return;
      queued = true;
      void oneAtATime("fwai:auto-assistant", async () => {
        const outcome = await settle();
        settled = outcome !== "unanswered" && outcome !== "unseen";
        if (current) reportAutomaticAssistant(accountId, progressAfter(outcome));
      }).finally(() => (queued = false));
    };
    attempt();
    window.addEventListener("focus", attempt);
    window.addEventListener("online", attempt);
    return () => {
      current = false;
      window.removeEventListener("focus", attempt);
      window.removeEventListener("online", attempt);
    };
  }, [accountId, question]);

  return null;
}
