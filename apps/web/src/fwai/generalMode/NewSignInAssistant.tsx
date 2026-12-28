// fwai: general mode turns the personal assistant on after a new sign-in. It waits for what it
// needs, a Claude set up later included, and says nothing when it cannot; the assistant's page and
// settings show how it stands.
import { useAtomValue } from "@effect/atom-react";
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
import { isElectron } from "../../env";
import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { useFwaiGatewayFlip } from "../../fwaiGateway/fwaiGatewaySwitch";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  readEnvironmentProviders,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { personalAgent } from "../../state/personalAgent";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { finishNewSignIn, useNewSignInPending } from "./generalModeSignIn";
import { useOpenAssistantAfterSignIn } from "./openAssistantAfterSignIn";
import {
  claudeStanding,
  type GatewayProgress,
  gatewayProgress,
  type LinkProgress,
  linkProgress,
  newSignInAssistantStep,
} from "./newSignInAssistantStep";
import { GATEWAY_LOCK, oneAtATime } from "./oneAtATime";
import { readProfessionalMode, useProfessionalMode } from "./professionalMode";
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the stored sign-in where there is no environment to set up, so that one added later is not set up by it
  useEffect(() => {
    if (accountId !== null && hasNoLocalEnvironment()) finishNewSignIn("assistant", accountId);
  }, [accountId]);

  if (account.status !== "signedIn" || environmentId === null) return null;
  return (
    <PendingAssistant
      key={`${account.user.id}:${environmentId}`}
      accountId={account.user.id}
      username={account.user.username}
      environmentId={environmentId}
      openAssistant={openAssistant}
    />
  );
}

function PendingAssistant(target: Target) {
  const pending = useNewSignInPending("assistant", target.accountId);
  return pending ? <AssistantTurnOn {...target} /> : null;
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
  if (cannotRead) return "never";
  return linkProgress({
    link,
    accountId,
    linksItself:
      isElectron && !cannotWrite && !cannotConfigure && !optOutAccounts.includes(accountId),
  });
}

function AssistantTurnOn(target: Target) {
  const { accountId, environmentId, openAssistant } = target;
  const professional = useProfessionalMode();
  const modeChosen = useModeChosen();
  const shared = useAtomValue(isSharedEnvironmentAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthAccessWriteScope);
  const canTurnOn = useAtomValue(
    serverEnvironment.enablePersonalAgentAutomatically.permissionAtom(environmentId),
  );
  const routesClaude = useEnvironmentSettings(
    environmentId,
    (settings) => settings.fwaiGatewayEnabled && settings.fwaiGatewayClaude,
  );
  const gateway = useGatewayProgress(target);
  const link = useLinkProgress(target);
  const providers = useEnvironmentProviders().get(environmentId);
  const getState = useAtomCommand(serverEnvironment.getPersonalAgent, QUIET);
  const enable = useAtomCommand(serverEnvironment.enablePersonalAgentAutomatically, QUIET);
  const refreshRelay = useAtomCommand(personalAgent.refresh, QUIET);

  const claude = claudeStanding(providers);
  const step = newSignInAssistantStep({
    mode: !modeChosen ? "unchosen" : professional ? "professional" : "general",
    denied: shared || denied,
    canTurnOn,
    gateway,
    routesClaude,
    link,
    hasClaude: claude !== null,
  });

  /** Null while waiting; changes when the environment may answer differently than before. */
  const question = step === "wait" ? null : `${step}:${claude}`;

  // Not per question: turning it on changes how Claude stands, and that attempt still counts.
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an attempt outlives this component, which unmounts at sign-out, and would go on with its last values
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  const readStep = useEffectEvent(() => (readProfessionalMode() ? "finish" : step));
  const settle = useEffectEvent(async () => {
    // Another window may be turning the Gateway on, which only that window knows.
    await oneAtATime(GATEWAY_LOCK, async () => {});
    return settleNewSignInAssistant({
      accountId,
      isCurrent: () => mounted.current,
      readStep: () => readStep(),
      readProviders: () => readEnvironmentProviders(environmentId) ?? [],
      getState: () => getState({ environmentId, input: {} }),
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment to turn the assistant on once its link, Gateway and Claude are ready; unanswered, again when the app is back in front or online; without a Claude that runs, again when one changes
  useEffect(() => {
    if (question === null) return;
    let queued = false;
    let refused = false;
    const attempt = () => {
      if (queued || refused) return;
      queued = true;
      void oneAtATime("fwai:auto-assistant", async () => {
        refused = (await settle()) === "noClaude";
      }).finally(() => (queued = false));
    };
    attempt();
    window.addEventListener("focus", attempt);
    window.addEventListener("online", attempt);
    return () => {
      window.removeEventListener("focus", attempt);
      window.removeEventListener("online", attempt);
    };
  }, [question]);

  return null;
}
