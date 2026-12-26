import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { msg, useGT, useMessages } from "gt-react";

import { endingGatewaySession } from "../fwai/cloudLink/endedGatewaySession";
import { readGatewayState, writeLocalGatewayReauthorize } from "../fwai/cloudLink/localGateway";
import { knownCopy } from "../fwai/knownCopy";
import { finishNewSignIn } from "../fwai/generalMode/generalModeSignIn";
import { useFwaiAccount } from "../fwaiAccount/useFwaiAccount";
import { approveFwaiDeviceCode } from "../fwaiAccount/session";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../hooks/useSettings";
import { readPrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import {
  flipFwaiGateway,
  fwaiGatewaySwitchView,
  switchFwaiGateway,
  useFwaiGatewayFlip,
} from "./fwaiGatewaySwitch";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: true };

/**
 * The fwai Gateway switch for one environment. Turning it on signs the environment in with the
 * account this app is already signed in to (it approves the environment's device code itself);
 * turning it off signs the environment out again.
 */
export function useFwaiGatewayRouting(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const account = useFwaiAccount();
  const routingSetting = useEnvironmentSettings(
    environmentId,
    (settings) => settings.fwaiGatewayEnabled,
  );
  const claude = useEnvironmentSettings(environmentId, (settings) => settings.fwaiGatewayClaude);
  const codex = useEnvironmentSettings(environmentId, (settings) => settings.fwaiGatewayCodex);
  const defaultProjectId = useEnvironmentSettings(
    environmentId,
    (settings) => settings.fwaiGatewayProjectId,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const stateQuery = useEnvironmentQuery(
    canManage ? serverEnvironment.fwaiGatewayState({ environmentId, input: {} }) : null,
  );
  const connect = useAtomCommand(serverEnvironment.fwaiGatewayConnect, COMMAND_OPTIONS);
  const disconnect = useAtomCommand(serverEnvironment.fwaiGatewayDisconnect, COMMAND_OPTIONS);
  const flipping = useFwaiGatewayFlip(environmentId);
  const [error, setError] = useState<string | null>(null);

  const state = stateQuery.data;
  const view = fwaiGatewaySwitchView({ enabled: routingSetting, state, flipping });
  const enabled = view.on;
  const signedIn = account.status === "signedIn";
  const request = { environmentId, input: {} };
  // Turning it off must stay possible even after the account signs out.
  const unavailableReason = !canManage
    ? gt`This session can't change this environment's providers.`
    : !enabled && !signedIn
      ? gt`Sign in to fwai to use your plan here.`
      : null;

  const setEnabled = async (next: boolean) => {
    if (view.pending || unavailableReason) return;
    setError(null);
    const outcome = await flipFwaiGateway(environmentId, next ? "on" : "off", () => {
      // The user's own choice replaces what a sign-in would still do.
      if (environmentId === readPrimaryEnvironmentId()) {
        writeLocalGatewayReauthorize(false);
        if (account.status === "signedIn") finishNewSignIn("gateway", account.user.id);
      }
      return switchFwaiGateway({
        next,
        connected: state?.status === "connected",
        connect: () => connect(request),
        disconnect: () =>
          endingGatewaySession(
            () => readGatewayState(environmentId),
            () => disconnect(request),
          ),
        approve: approveFwaiDeviceCode,
        updateSettings,
      }).catch((cause: unknown) =>
        cause instanceof Error ? cause.message : msg("Could not turn on fwai Gateway."),
      );
    });
    if (outcome.ran) setError(outcome.error);
  };

  const status = (() => {
    if (flipping === "off") return gt`Turning off…`;
    if (view.pending) return gt`Connecting with your fwai account…`;
    if (error) return knownCopy(error, m);
    if (unavailableReason) return unavailableReason;
    if (state?.status === "error") return knownCopy(state.message, m);
    if (view.reconnect) {
      return gt`fwai Gateway is signed out on this computer. Turn it on to sign in again.`;
    }
    if (enabled && state?.status === "connected") {
      return state.username
        ? gt`Using ${{ username: state.username }}'s fwai plan.`
        : gt`Using your fwai plan.`;
    }
    return null;
  })();

  /** Routes one provider; turning one on while routing is off turns routing on for it alone. */
  const setProviderEnabled = async (driver: "claudeAgent" | "codex", next: boolean) => {
    const patch =
      driver === "claudeAgent" ? { fwaiGatewayClaude: next } : { fwaiGatewayCodex: next };
    if (next && !enabled) {
      updateSettings(
        driver === "claudeAgent"
          ? { fwaiGatewayClaude: true, fwaiGatewayCodex: false }
          : { fwaiGatewayClaude: false, fwaiGatewayCodex: true },
      );
      await setEnabled(true);
      return;
    }
    updateSettings(patch);
  };

  const routesDriver = (driver: string) =>
    enabled && ((driver === "claudeAgent" && claude) || (driver === "codex" && codex));

  return {
    canManage,
    enabled,
    claude,
    codex,
    defaultProjectId,
    setDefaultProjectId: (projectId: string | null) =>
      updateSettings({ fwaiGatewayProjectId: projectId }),
    setProviderEnabled,
    routesDriver,
    connected: state?.status === "connected",
    busy: view.pending,
    /** The last flip or the server's sign-in failed; the switch is back where it was. */
    failed: error !== null || state?.status === "error" || view.reconnect,
    unavailableReason,
    status,
    setEnabled,
  };
}
