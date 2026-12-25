// fwai: Focus is an experiment for dev and Preview builds only (dobig/fwai_code#682). A production
// build, or one whose variant is missing or unknown, never shows its switch or tab and never
// subscribes, whatever this device saved.
import Constants from "expo-constants";

import type { Preferences } from "../../persistence/mobile-preferences";
import { focusAvailableForVariant, focusTabEnabledFor } from "./focusVariant";

export const FOCUS_AVAILABLE = focusAvailableForVariant(Constants.expoConfig?.extra?.appVariant);

/** The tab is in the bar: the build offers Focus and Labs turned it on on this device. */
export function focusTabEnabled(saved: Pick<Preferences, "fwaiFocusEnabled"> | undefined): boolean {
  return focusTabEnabledFor(FOCUS_AVAILABLE, saved);
}
