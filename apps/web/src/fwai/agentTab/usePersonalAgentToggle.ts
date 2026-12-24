// fwai: turning the personal agent on or off from outside Settings (the Agent tab's page).
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";

import { toastManager } from "../../components/ui/toast";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { personalAgent } from "../../state/personalAgent";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const errorMessage = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Try again.";

/**
 * Off goes through the relay, so it works from any device. On reuses the agent's last provider and
 * thread in the primary environment; one never set up there opens Settings → Agent instead.
 */
export function usePersonalAgentToggle() {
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
          title: "Could not turn the agent off",
          description: errorMessage(squashAtomCommandFailure(result)),
        });
      }
      return;
    }
    if (environmentId === null) {
      openSettings("Choose where the agent runs");
      return;
    }
    const current = await getState({ environmentId, input: {} });
    if (current._tag === "Failure") {
      if (!isAtomCommandInterrupted(current)) {
        openSettings("Set up the agent first", errorMessage(squashAtomCommandFailure(current)));
      }
      return;
    }
    if (!current.value.relayLinked || current.value.providerInstanceId === null) {
      openSettings(
        "Set up the agent first",
        current.value.relayLinked
          ? "Choose its provider and what it may read."
          : "Link this environment to fwai Connect first.",
      );
      return;
    }
    const result = await setEnabled({ environmentId, input: { enabled: true } });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      openSettings("Could not turn the agent on", errorMessage(squashAtomCommandFailure(result)));
    }
  };

  const set = async (enabled: boolean) => {
    setBusy(true);
    await apply(enabled);
    await refresh();
    setBusy(false);
  };

  return { busy, set };
}
