// fwai: whether this client is in professional mode or, by default, general mode
// (dobig/fwai_code#833). Every general mode change reads the mode through these two.
import {
  getClientSettings,
  useClientSettings,
  useClientSettingsHydrated,
} from "../../hooks/useSettings";

/**
 * For components: follows the setting, so a change shows without a reload. It is false until the
 * saved settings load. FirstRunGate waits for that, so the sidebar, chat and settings need not;
 * what mounts outside it (FwaiAccountShell, /welcome) must check `useProfessionalModeLoaded` too.
 */
export function useProfessionalMode(): boolean {
  return useClientSettings((settings) => settings.fwaiProfessionalMode);
}

/** Whether `useProfessionalMode` is the saved choice yet. */
export function useProfessionalModeLoaded(): boolean {
  return useClientSettingsHydrated();
}

/**
 * For code outside React. Never call it while rendering: the React Compiler caches the answer.
 * It is false until the saved settings load; await `ensureClientSettingsHydrated()` first when a
 * wrong answer at startup matters.
 */
export function readProfessionalMode(): boolean {
  return getClientSettings().fwaiProfessionalMode;
}
