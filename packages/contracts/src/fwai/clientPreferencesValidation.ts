import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ClientSettingsSchema } from "../settings.ts";
import {
  FWAI_CLIENT_SETTINGS_UNPUSHABLE_KEYS,
  FWAI_MOBILE_PREFERENCE_KEYS,
  FWAI_WEB_PREFERENCE_KEYS,
  type FwaiClientPreferenceBlock,
} from "./clientPreferences.ts";

// Checked as the settings clients hold, so a legacy stored form (`confirmQuit: true`) is refused.
const clientSettingsFields: Readonly<Record<string, Schema.Decoder<unknown>>> = Object.fromEntries(
  Object.entries(ClientSettingsSchema.fields).map(([key, field]) => [key, Schema.toType(field)]),
);

const pushableClientSettingsKeys = Object.keys(clientSettingsFields).filter(
  (key) => !FWAI_CLIENT_SETTINGS_UNPUSHABLE_KEYS.has(key),
);

/** The keys a push may set in a block. */
export function fwaiPushableClientPreferenceKeys(
  block: FwaiClientPreferenceBlock,
): ReadonlyArray<string> {
  switch (block) {
    case "clientSettings":
      return pushableClientSettingsKeys;
    case "webPreferences":
      return FWAI_WEB_PREFERENCE_KEYS;
    case "mobilePreferences":
      return FWAI_MOBILE_PREFERENCE_KEYS;
  }
}

/**
 * Why a value cannot be pushed, or null. ClientSettings are checked against their schema here; web
 * and mobile values only by key, and again by the client that adopts them.
 */
export function fwaiClientPreferenceProblem(
  block: FwaiClientPreferenceBlock,
  key: string,
  value: unknown,
): string | null {
  if (!fwaiPushableClientPreferenceKeys(block).includes(key)) {
    return `"${key}" is not a ${block} key a push can set.`;
  }
  if (block !== "clientSettings") return null;
  const field = clientSettingsFields[key];
  if (field === undefined) return `"${key}" is not a client setting.`;
  const decoded = Schema.decodeUnknownResult(field)(value);
  return Result.isSuccess(decoded)
    ? null
    : `"${key}" has a value the client setting does not accept: ${decoded.failure.message.slice(0, 300)}`;
}
