import type { Preferences } from "../../persistence/mobile-preferences";

const FOCUS_VARIANTS: ReadonlySet<unknown> = new Set(["development", "preview"]);

/** `appVariant` from the Expo config; anything but a dev or Preview build hides Focus. */
export function focusAvailableForVariant(appVariant: unknown): boolean {
  return FOCUS_VARIANTS.has(appVariant);
}

export function focusTabEnabledFor(
  available: boolean,
  saved: Pick<Preferences, "fwaiFocusEnabled"> | undefined,
): boolean {
  return available && saved?.fwaiFocusEnabled === true;
}
