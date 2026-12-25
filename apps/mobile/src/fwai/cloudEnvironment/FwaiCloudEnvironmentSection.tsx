// fwai: Settings → Environments → Connect to cloud environment on the phone.
import { useAtomValue } from "@effect/atom-react";
import {
  type FwaiCloudEnvironmentController,
  fwaiCloudEnvironmentSwitchVisible,
  type FwaiCloudEnvironmentViewState,
} from "@t3tools/client-runtime/fwai-cloud-environment";
import { EnvironmentId, type FwaiCloudEnvironmentErrorCode } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { refreshFwaiCloudEnvironmentWhenIdle } from "@t3tools/client-runtime/fwai-cloud-environment";
import { useEffect } from "react";
import { View } from "react-native";

import { useFwaiAccount } from "../../features/cloud/fwaiAccount";
import { SettingsActionRow } from "../../features/settings/components/SettingsActionRow";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { serverEnvironment } from "../../state/server";
import {
  getFwaiCloudEnvironmentController,
  useFwaiCloudEnvironmentState,
} from "./cloudEnvironmentController";

const NO_CLOUD_SETTINGS_ATOM = Atom.make(null);

export function FwaiCloudEnvironmentSection() {
  const controller = getFwaiCloudEnvironmentController();
  const signedIn = useFwaiAccount()?.status === "signedIn";
  const state = useFwaiCloudEnvironmentState(controller);
  if (
    controller === null ||
    // A phone has no environment of its own; the cloud environment routes through the gateway itself.
    !fwaiCloudEnvironmentSwitchVisible({
      configured: true,
      signedIn,
      ownEnvironmentRouting: null,
      state,
    })
  ) {
    return null;
  }
  return <CloudEnvironmentSwitch controller={controller} state={state} />;
}

function CloudEnvironmentSwitch({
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

  const subtitle = notEntitled
    ? gt`Needs an administrator to turn this on for your account.`
    : state.phase === "error" && state.error !== null
      ? [errorText(state.error.code), state.error.detail].filter(Boolean).join(" ")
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

  return (
    <View collapsable={false} className="mb-5">
      <SettingsSection title={gt`Cloud environment`}>
        <SettingsSwitchRow
          icon="cloud"
          label={gt`Connect to cloud environment`}
          subtitle={subtitle}
          value={state.desired}
          disabled={notEntitled || busy || state.entitled === null}
          onValueChange={(value) => void controller.setEnabled(value)}
        />
        {state.phase === "error" && !notEntitled ? (
          <SettingsActionRow
            icon="arrow.clockwise"
            label={gt({ context: "button, tries a failed step again" })`Retry`}
            onPress={() => void controller.retry()}
          />
        ) : null}
      </SettingsSection>
    </View>
  );
}
