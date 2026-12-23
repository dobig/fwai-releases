import { UsageProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { getLocalStorageItem } from "../../hooks/useLocalStorage"; // fwai: saves notify readers
import { useLocalStorage, writeLocalStorageValue } from "~/hooks/useLocalStorage"; // fwai:

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
/* fwai: exported */ export const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", windowDays: 30 };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    return getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema) ?? DEFAULT_PREFERENCES;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  try {
    writeLocalStorageValue(STORAGE_KEY, preferences, preferences, UsagePagePreferencesSchema); // fwai:
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
}

// fwai: follows writes from any window, an adopted push included.
/* fwai: */ export function useUsagePagePreferences() {
  return useLocalStorage(STORAGE_KEY, DEFAULT_PREFERENCES, UsagePagePreferencesSchema); // fwai:
} // fwai:
