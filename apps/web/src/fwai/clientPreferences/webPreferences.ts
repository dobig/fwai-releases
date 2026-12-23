// fwai: how web and desktop read, check, apply and watch each pushable preference
// (FWAI_WEB_PREFERENCE_KEYS). A value is checked with the schema its owner reads it with, so what
// is applied is what the owner uses, and a report says only what is really in effect.
import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import {
  FWAI_WEB_PROJECT_ORDER_KEY,
  type FwaiWebPreferenceKey,
  VoiceTranscriptionDestination,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ISSUE_SAVED_VIEWS } from "../../components/issue/issueSavedViews";
import { PULL_REQUEST_SAVED_VIEWS } from "../../components/pullRequest/pullRequestSavedViews";
import { UsagePagePreferencesSchema } from "../../components/usage/usagePagePreferences";
import { readThemeHalves, subscribeRenderedAppearance } from "../../hooks/useTheme";
import { subscribeLocalStorageKey, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  getCustomThemes,
  subscribeToCustomThemes,
  THEME_HALVES_STORAGE_KEY,
} from "../../themePalette";
import { useUiStateStore } from "../../uiStateStore";

export interface FwaiWebPreference {
  /** The value to apply, or none when the owner could not read it. */
  readonly check: (value: unknown) => Option.Option<unknown>;
  readonly apply: (value: unknown) => void;
  /** What is in effect now, as pushed; undefined when nothing is set. */
  readonly read: () => unknown;
  readonly subscribe: (onChange: () => void) => () => void;
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** A preference its owner reads and writes through `useLocalStorage`, which follows writes. */
function stored<T, E>(key: string, schema: Schema.Codec<T, E>): FwaiWebPreference {
  const decode = Schema.decodeUnknownOption(schema);
  const encode = Schema.encodeUnknownOption(schema);
  return {
    check: decode,
    apply: (value) => writeLocalStorageValue(key, value as T, value as T, schema),
    read: () => {
      const value = parseJson(readStorage(key));
      return value === undefined
        ? undefined
        : Option.getOrUndefined(decode(value).pipe(Option.flatMap(encode)));
    },
    subscribe: (onChange) => subscribeLocalStorageKey(key, onChange),
  };
}

/**
 * The theme library and theme halves are cached by readers that follow only other windows'
 * writes, so an adopted value is announced the way another window's write would be.
 */
function writeRaw(key: string, value: unknown): void {
  const storage = window.localStorage;
  const oldValue = storage.getItem(key);
  const newValue = value === null ? null : JSON.stringify(value);
  if (newValue === null) storage.removeItem(key);
  else storage.setItem(key, newValue);
  window.dispatchEvent(
    new StorageEvent("storage", { key, oldValue, newValue, storageArea: storage }),
  );
}

const toJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

const ThemeLibrary = Schema.Array(Schema.Record(Schema.String, Schema.Json));
const ThemeHalves = Schema.NullOr(
  Schema.Struct({
    light: Schema.optionalKey(Schema.String),
    dark: Schema.optionalKey(Schema.String),
  }),
);
const ProjectOrder = Schema.Array(Schema.String);

// voiceConsent.ts keeps these private; a pending grant is the settings page's own state.
const AudioGrant = Schema.Struct({
  id: Schema.String,
  destination: Schema.Union([
    VoiceTranscriptionDestination,
    Schema.Struct({ kind: Schema.Literal("device") }),
  ]),
});

export const FWAI_WEB_PREFERENCES: Readonly<Record<FwaiWebPreferenceKey, FwaiWebPreference>> = {
  "t3code:typography-advanced": stored("t3code:typography-advanced", Schema.Boolean),
  "t3code:usage-page-preferences:v1": stored(
    "t3code:usage-page-preferences:v1",
    UsagePagePreferencesSchema,
  ),
  "t3code:pull-request-comment-filter:v1": stored(
    "t3code:pull-request-comment-filter:v1",
    Schema.Struct({ bots: Schema.Boolean, resolved: Schema.Boolean }),
  ),
  "t3code:themes:v1": {
    check: Schema.decodeUnknownOption(ThemeLibrary),
    apply: (value) => writeRaw(CUSTOM_THEMES_STORAGE_KEY, value),
    read: () => toJson(getCustomThemes()),
    subscribe: subscribeToCustomThemes,
  },
  "t3code:theme-halves:v1": {
    check: Schema.decodeUnknownOption(ThemeHalves),
    apply: (value) => writeRaw(THEME_HALVES_STORAGE_KEY, value),
    read: () => readThemeHalves() ?? null,
    subscribe: subscribeRenderedAppearance,
  },
  [FWAI_WEB_PROJECT_ORDER_KEY]: {
    check: Schema.decodeUnknownOption(ProjectOrder),
    // The store saves itself; the rest of its state is this window's own.
    apply: (value) => useUiStateStore.setState({ projectOrder: [...(value as Array<string>)] }),
    read: () => useUiStateStore.getState().projectOrder,
    subscribe: (onChange) =>
      useUiStateStore.subscribe((state, previous) => {
        if (state.projectOrder !== previous.projectOrder) onChange();
      }),
  },
  "t3.issues.savedViews": stored(ISSUE_SAVED_VIEWS.storageKey, ISSUE_SAVED_VIEWS.schema),
  "t3.pullRequests.savedViews": stored(
    PULL_REQUEST_SAVED_VIEWS.storageKey,
    PULL_REQUEST_SAVED_VIEWS.schema,
  ),
  "t3code:voice-audio-grant:v1": stored(
    "t3code:voice-audio-grant:v1",
    Schema.Union([Schema.NullOr(AudioGrant), Schema.Literal("off")]),
  ),
  "t3code:voice-cleanup-grant:v1": stored(
    "t3code:voice-cleanup-grant:v1",
    Schema.NullOr(Schema.String),
  ),
  "t3code:voice-raw-audio:v1": stored("t3code:voice-raw-audio:v1", Schema.NullOr(Schema.Boolean)),
  "t3code.hiddenNavigationEntries": stored(
    "t3code.hiddenNavigationEntries",
    Schema.Array(Schema.Literals(OPTIONAL_NAVIGATION_ENTRIES)),
  ),
  "t3code.resizeImageAttachments": stored("t3code.resizeImageAttachments", Schema.Boolean),
  "t3code.diffHideTestFiles": stored("t3code.diffHideTestFiles", Schema.Boolean),
};
