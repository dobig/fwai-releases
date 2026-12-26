import { fwaiFeatureOpen } from "@t3tools/shared/fwaiFeatureStages";

import type { Preferences } from "../../persistence/mobile-preferences";
import { mobileFeatureEnvironment } from "../fwaiFeatureEnvironment";

/** `appVariant` from the Expo config; Focus is open where the phased feature table says. */
export function focusAvailableForVariant(appVariant: unknown): boolean {
  return fwaiFeatureOpen("focus", mobileFeatureEnvironment(appVariant));
}

export function focusTabEnabledFor(
  available: boolean,
  saved: Pick<Preferences, "fwaiFocusEnabled"> | undefined,
): boolean {
  return available && saved?.fwaiFocusEnabled === true;
}
