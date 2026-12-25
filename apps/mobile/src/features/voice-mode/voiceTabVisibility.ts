import type { NavigationTab } from "../layout/workspace/navigation-tab-order";
import { voiceModeAvailable } from "./availability";

/** fwai: the Voice tab stays hidden until voice mode is turned on in Settings. */
export function withVoiceTabHidden(
  hidden: ReadonlyArray<NavigationTab>,
  voiceModeEnabled: boolean | undefined,
): ReadonlyArray<NavigationTab> {
  const offered = voiceModeAvailable() && voiceModeEnabled === true;
  return offered || hidden.includes("voice") ? hidden : [...hidden, "voice"];
}
