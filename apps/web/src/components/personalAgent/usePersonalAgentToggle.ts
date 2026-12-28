import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { failureCopy } from "~/fwai/knownCopy";
import { assistantUsedByHand } from "~/fwai/generalMode/assistantByHand";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { personalAgent } from "~/state/personalAgent";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";

/**
 * Off goes through the relay, so it works from any device. On reuses the agent's last provider and
 * thread in the primary environment; one never set up there opens its settings instead.
 */
export function usePersonalAgentToggle() {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const environmentId = usePrimaryEnvironmentId();
  const disable = useAtomCommand(personalAgent.disable, { reportFailure: false });
  const refresh = useAtomCommand(personalAgent.refresh, { reportFailure: false });
  const getState = useAtomCommand(serverEnvironment.getPersonalAgent, { reportFailure: false });
  const setEnabled = useAtomCommand(serverEnvironment.setPersonalAgentEnabled, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);

  const openSettings = (title: string, description?: string) => {
    toastManager.add({ type: "info", title, ...(description ? { description } : {}) });
    void router.navigate({ to: "/settings/agent" });
  };

  // No try/finally: the React Compiler cannot lower it, and atom commands report failures as values.
  const apply = async (enabled: boolean) => {
    if (!enabled) {
      const result = await disable();
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not turn the agent off`,
          description: failureCopy(squashAtomCommandFailure(result), m, gt`Try again.`),
        });
      }
      return;
    }
    if (environmentId === null) {
      openSettings(gt`Choose where the agent runs`);
      return;
    }
    const current = await getState({ environmentId, input: {} });
    if (current._tag === "Failure") {
      if (!isAtomCommandInterrupted(current)) {
        openSettings(
          gt`Set up the agent first`,
          failureCopy(squashAtomCommandFailure(current), m, gt`Try again.`),
        );
      }
      return;
    }
    if (!current.value.relayLinked || current.value.providerInstanceId === null) {
      openSettings(
        gt`Set up the agent first`,
        current.value.relayLinked
          ? gt`Choose its provider and what it may read.`
          : gt`Link this environment to fwai Connect first.`,
      );
      return;
    }
    const result = await setEnabled({ environmentId, input: { enabled: true } });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      openSettings(
        gt`Could not turn the agent on`,
        failureCopy(squashAtomCommandFailure(result), m, gt`Try again.`),
      );
    }
  };

  const set = async (enabled: boolean) => {
    assistantUsedByHand();
    setBusy(true);
    await apply(enabled);
    await refresh();
    setBusy(false);
  };

  return { busy, set };
}
