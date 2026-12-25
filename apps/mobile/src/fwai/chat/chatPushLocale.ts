import type { RelayChat } from "@t3tools/client-runtime/state/chat";

/**
 * The language to report to the relay, or null: only once the relay has answered for a signed-in
 * account with messages on, only when it differs, and once per value, so a failed write is not
 * retried in a loop.
 */
export function pushLocaleToReport(input: {
  readonly preferences: Pick<
    RelayChat.RelayChatPreferencesState,
    "loaded" | "signedIn" | "enabled" | "saving" | "pushLocale"
  >;
  readonly locale: string;
  readonly alreadyAsked: string | null;
}): string | null {
  const { preferences, locale } = input;
  if (!preferences.loaded || !preferences.signedIn || !preferences.enabled) return null;
  if (preferences.saving || preferences.pushLocale === locale) return null;
  return input.alreadyAsked === locale ? null : locale;
}

/**
 * The account to ask notification permission (and register the push token) for, or null: once
 * the relay says messages are on, wherever they were turned on, and once per account.
 */
export function chatNotificationsToAllow(input: {
  readonly preferences: Pick<
    RelayChat.RelayChatPreferencesState,
    "loaded" | "signedIn" | "enabled"
  >;
  readonly userId: string | null;
  readonly alreadyAllowedFor: string | null;
}): string | null {
  const { preferences, userId } = input;
  if (userId === null || !preferences.loaded || !preferences.signedIn || !preferences.enabled) {
    return null;
  }
  return input.alreadyAllowedFor === userId ? null : userId;
}
