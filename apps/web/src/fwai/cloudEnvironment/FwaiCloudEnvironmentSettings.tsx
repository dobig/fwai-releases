// fwai: Settings → Environments → Connect to cloud environment.
import { useAtomValue } from "@effect/atom-react";
import {
  type FwaiCloudEnvironmentController,
  fwaiCloudEnvironmentSwitchVisible,
  type FwaiCloudEnvironmentViewState,
} from "@t3tools/client-runtime/fwai-cloud-environment";
import { EnvironmentId, type FwaiCloudEnvironmentErrorCode } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { refreshFwaiCloudEnvironmentWhenIdle } from "@t3tools/client-runtime/fwai-cloud-environment";
import { joinSentences } from "@t3tools/client-runtime/errors";
import { useEffect } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { FwaiLocalExecSettings } from "../localExec/FwaiLocalExecSettings";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { serverEnvironment } from "../../state/server";
import {
  getFwaiCloudEnvironmentController,
  useFwaiCloudEnvironmentState,
} from "./cloudEnvironmentController";

/** Route through fwai Gateway on this client's own environment; null on hosted web, which has none. */
const fwaiOwnEnvironmentRoutingAtom = Atom.make((get): boolean | null => {
  const local = get(localEnvironmentIdAtom);
  if (local === null) return null;
  return get(serverEnvironment.settingsValueAtom(local))?.fwaiGatewayEnabled === true;
}).pipe(Atom.withLabel("fwai-cloud-environment:own-environment-routing"));

export function FwaiCloudEnvironmentSettings() {
  const account = useFwaiAccount();
  const ownEnvironmentRouting = useAtomValue(fwaiOwnEnvironmentRoutingAtom);
  return (
    <FwaiCloudEnvironmentSwitch
      controller={getFwaiCloudEnvironmentController()}
      signedIn={account.status === "signedIn"}
      ownEnvironmentRouting={ownEnvironmentRouting}
    />
  );
}

/**
 * Hidden without a control plane, without an account, or while this client's own environment
 * does not route through fwai Gateway. A running environment stays reachable so it can always be
 * turned off.
 */
export function FwaiCloudEnvironmentSwitch(props: {
  readonly controller: FwaiCloudEnvironmentController | null;
  readonly signedIn: boolean;
  readonly ownEnvironmentRouting: boolean | null;
}) {
  const state = useFwaiCloudEnvironmentState(props.controller);
  if (
    props.controller === null ||
    !fwaiCloudEnvironmentSwitchVisible({
      configured: true,
      signedIn: props.signedIn,
      ownEnvironmentRouting: props.ownEnvironmentRouting,
      state,
    })
  ) {
    return null;
  }
  return <FwaiCloudEnvironmentSection controller={props.controller} state={state} />;
}

const NO_CLOUD_SETTINGS_ATOM = Atom.make(null);

function FwaiCloudEnvironmentSection({
  controller,
  state,
}: {
  readonly controller: FwaiCloudEnvironmentController;
  readonly state: FwaiCloudEnvironmentViewState;
}) {
  const gt = useGT();
  const cloudSettings = useAtomValue(
    state.environmentId === null
      ? NO_CLOUD_SETTINGS_ATOM
      : serverEnvironment.settingsValueAtom(EnvironmentId.make(state.environmentId)),
  );
  const routed = cloudSettings === null ? state.routed : cloudSettings.fwaiGatewayEnabled === true;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the grant and the control plane's state each time the section shows, so a switch flipped elsewhere (an agent, another device) shows; the server is the source of truth
  useEffect(() => {
    refreshFwaiCloudEnvironmentWhenIdle(controller);
  }, [controller]);
  // A flip begun outside Settings (an agent's) can settle before the grant was read.
  const grantUnread =
    state.entitled === null && (state.phase === "off" || state.phase === "connected");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the grant the control plane holds once such a flip settles, so the switch is not left disabled
  useEffect(() => {
    if (grantUnread) refreshFwaiCloudEnvironmentWhenIdle(controller);
  }, [controller, grantUnread]);

  const name = state.displayName ?? gt`your cloud environment`;
  const notEntitled = state.entitled === false;
  const busy =
    state.phase === "loading" ||
    state.phase === "initializing" ||
    state.phase === "connecting" ||
    state.phase === "stopping";

  const errorText = (code: FwaiCloudEnvironmentErrorCode) => {
    switch (code) {
      case "not_entitled":
        return gt`Your account is not allowed a cloud environment. Ask an administrator.`;
      case "capacity_full":
        return gt`The cloud is full right now. Try again later.`;
      case "provision_failed":
        return gt`The cloud environment could not start.`;
      case "unauthorized":
        return gt`Sign in to fwai again, then retry.`;
      case "unreachable":
        return gt`Could not reach the cloud environment service.`;
      case "timeout":
        return state.error?.retry === "off"
          ? gt`The cloud environment is taking longer than expected to stop. Retry to check again.`
          : gt`The cloud environment is taking longer than expected. It keeps starting in the background; retry to check again.`;
      case "unknown":
        return gt`Something went wrong.`;
    }
  };

  // What the control plane says it is doing; a control plane that says nothing gets the general line.
  const initializingText = () => {
    switch (state.stage) {
      case "queued":
        return gt`Choosing a computer…`;
      case "creating":
        return gt`Creating your environment… The first start takes a few minutes.`;
      case "starting-container":
        return gt`Starting ${{ name }}…`;
      case "awaiting-sign-in":
        return gt`Waiting for sign-in approval…`;
      case "signing-in":
        return gt`Signing in to fwai Connect…`;
      case "connecting-tunnel":
      case "ready":
        return gt`Connecting…`;
      case "stopping":
      case null:
        return gt`Starting ${{ name }}. The first start takes a few minutes.`;
    }
  };

  const description = notEntitled
    ? gt`Needs an administrator to turn this on for your account.`
    : state.phase === "error" && state.error !== null
      ? joinSentences([errorText(state.error.code), state.error.detail])
      : state.phase === "initializing"
        ? initializingText()
        : state.phase === "connecting"
          ? gt`Connecting to ${{ name }}…`
          : state.phase === "connected"
            ? routed
              ? gt`Connected to ${{ name }}. Agents there use your fwai plan.`
              : gt`Connected to ${{ name }}.`
            : state.phase === "stopping"
              ? gt`Stopping ${{ name }}…`
              : gt`A cloud computer for your account that keeps working when this one sleeps. Turning it off stops it and keeps its files.`;

  const status =
    state.phase === "connected"
      ? gt({ context: "cloud environment status" })`Connected`
      : state.phase === "initializing"
        ? gt({ context: "cloud environment status" })`Starting`
        : state.phase === "connecting"
          ? gt({ context: "cloud environment status" })`Connecting`
          : state.phase === "stopping"
            ? gt({ context: "cloud environment status" })`Stopping`
            : state.phase === "error"
              ? gt({ context: "cloud environment status" })`Error`
              : null;

  return (
    <SettingsSection title={gt`Cloud environment`}>
      <SettingsRow
        title={gt`Connect to cloud environment`}
        description={
          <span role={state.phase === "error" ? "alert" : undefined}>{description}</span>
        }
        status={status}
        control={
          <div className="flex items-center gap-2">
            {state.phase === "error" && !notEntitled ? (
              <Button size="sm" variant="outline" onClick={() => void controller.retry()}>
                {gt({ context: "button, tries a failed step again" })`Retry`}
              </Button>
            ) : null}
            <Switch
              checked={state.desired}
              disabled={notEntitled || busy || state.entitled === null}
              aria-label={gt`Connect to cloud environment`}
              onCheckedChange={(checked) => void controller.setEnabled(Boolean(checked))}
            />
          </div>
        }
      />
      {isLocalEnvironmentDisabled() ? (
        <SettingsRow
          title={gt`Sync and commands on this computer`}
          description={gt`Unavailable while this computer's local environment is off. Folder sync and running cloud commands here both need it; turn it on under Environments.`}
          status={gt({ context: "cloud environment status" })`Unavailable`}
        />
      ) : (
        <FwaiLocalExecSettings />
      )}
    </SettingsSection>
  );
}
