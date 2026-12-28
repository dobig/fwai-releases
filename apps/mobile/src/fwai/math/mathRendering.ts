/** Formulas render unless the device turned Render math off (upstream: only once turned on). */
export function mathRenderingOn(
  preferences: { readonly mathRenderingEnabled?: boolean } | null | undefined,
) {
  return preferences?.mathRenderingEnabled !== false;
}
