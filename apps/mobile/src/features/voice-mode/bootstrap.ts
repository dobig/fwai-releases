import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { AsyncResult } from "effect/reactivity";
import { useEffect } from "react";
import { AppState } from "react-native";

import { mobilePreferencesAtom } from "../../state/preferences";
import { voiceModeAvailable } from "./availability";
import { voiceMode } from "./engine";

/** Asks the relay whether voice is offered after sign-in and when the app comes back. */
export function useVoiceModeBootstrap(): void {
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled =
    voiceModeAvailable() &&
    AsyncResult.isSuccess(preferences) &&
    preferences.value.voiceModeEnabled === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- voice runs outside React; the Settings switch and the account decide whether it may.
  useEffect(() => {
    voiceMode.setAllowed(enabled);
    if (enabled) void voiceMode.refreshAvailability(signedIn);
  }, [signedIn, enabled]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to AppState, an external system.
  useEffect(() => {
    if (!voiceModeAvailable()) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void voiceMode.refreshAvailability();
    });
    return () => subscription.remove();
  }, []);
}
