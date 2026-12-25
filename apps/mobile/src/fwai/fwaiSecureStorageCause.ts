/**
 * The native reason behind a failed expo-secure-store call (e.g. the Keychain's
 * "User interaction is not allowed." when the device is locked), appended to
 * MobileSecureStorageError's message so a report names it.
 */
export function fwaiSecureStorageCause(cause: unknown): string {
  if (cause === null || cause === undefined) return "";
  const code =
    typeof cause === "object" && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : null;
  const raw = cause instanceof Error ? cause.message : String(cause);
  const reason = raw.replace(/\s+/g, " ").trim();
  if (reason === "" && code === null) return "";
  return ` ${[code, reason].filter(Boolean).join(": ")}`;
}
