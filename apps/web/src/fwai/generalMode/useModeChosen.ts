// fwai: whether the mode is the user's choice yet, for what general mode does by itself.
import { useClientSettings } from "../../hooks/useSettings";
import { isHostedStaticApp } from "../../hostedPairing";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { useProfessionalModeLoaded } from "./professionalMode";

/** This client has no environment of its own to set anything up on. */
export const hasNoLocalEnvironment = () => isHostedStaticApp() || isLocalEnvironmentDisabled();

/** The saved mode is loaded, and first run, which offers the choice, is over where there is one. */
export function useModeChosen(): boolean {
  const loaded = useProfessionalModeLoaded();
  const welcomed = useClientSettings((settings) => settings.onboardingCompletedAt !== null);
  return loaded && (welcomed || hasNoLocalEnvironment());
}
