import { useAtomValue } from "@effect/atom-react";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useMemo, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useEnvironments } from "../../state/environments";
import { personalAgent, personalAgentWindowAtom } from "../../state/personalAgent";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { alertAgentOperationFailure } from "./agentOperationAlert";

const failureMessage = (failure: unknown, fallback: string) =>
  failure instanceof Error && failure.message ? failure.message : fallback;

/** This person's own environments this session may set the agent up in; shared ones never. */
export function useAgentEnvironments() {
  const { environments } = useEnvironments();
  const own = useMemo(
    () => environments.filter((environment) => !isSharedEnvironmentEntry(environment.entry)),
    [environments],
  );
  const permitted = useEnvironmentsWithScope(own, AuthAccessWriteScope);
  return useMemo(
    () => own.filter((environment) => permitted.has(environment.environmentId)),
    [own, permitted],
  );
}

/**
 * Opens the agent's conversation, wherever it runs, the old one while the agent is off: tasks it
 * started may still ask there. Without one, the settings that turn it on.
 */
export function useOpenPersonalAgent() {
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const window = useAtomValue(personalAgentWindowAtom);
  return () => {
    if (window === null) {
      openSettings(navigation, "SettingsAgent");
      return;
    }
    selectDetail({
      name: "Thread",
      params: { environmentId: String(window.environmentId), threadId: String(window.threadId) },
    });
  };
}

/**
 * Off goes through the relay, so it works from any device. On reuses the agent's last provider
 * and thread in this person's only environment; anything else opens its settings instead.
 */
export function usePersonalAgentToggle() {
  const gt = useGT();
  const navigation = useNavigation();
  const environments = useAgentEnvironments();
  const disable = useAtomCommand(personalAgent.disable, { reportFailure: false });
  const refresh = useAtomCommand(personalAgent.refresh, { reportFailure: false });
  const getState = useAtomCommand(serverEnvironment.getPersonalAgent, { reportFailure: false });
  const setEnabled = useAtomCommand(serverEnvironment.setPersonalAgentEnabled, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);

  const setUp = (title?: string, message?: string) => {
    openSettings(navigation, "SettingsAgent");
    if (title !== undefined) Dialog.alert(title, message);
  };

  const apply = async (enabled: boolean) => {
    if (!enabled) {
      const result = await disable();
      await alertAgentOperationFailure(result, gt`Could not turn the agent off`);
      return;
    }
    const environmentId = environments.length === 1 ? environments[0]!.environmentId : null;
    if (environmentId === null) {
      setUp();
      return;
    }
    const current = await getState({ environmentId, input: {} });
    if (current._tag === "Failure") {
      if (!isAtomCommandInterrupted(current)) {
        setUp(
          gt`Set up the agent first`,
          failureMessage(squashAtomCommandFailure(current), gt`Try again.`),
        );
      }
      return;
    }
    if (!current.value.relayLinked || current.value.providerInstanceId === null) {
      setUp(
        gt`Set up the agent first`,
        current.value.relayLinked ? undefined : gt`Link this environment to fwai Connect first.`,
      );
      return;
    }
    const result = await setEnabled({ environmentId, input: { enabled: true } });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setUp(
        gt`Could not turn the agent on`,
        failureMessage(squashAtomCommandFailure(result), gt`Try again.`),
      );
    }
  };

  const set = async (enabled: boolean) => {
    setBusy(true);
    await apply(enabled).finally(async () => {
      await refresh();
      setBusy(false);
    });
  };

  return { busy, set };
}
