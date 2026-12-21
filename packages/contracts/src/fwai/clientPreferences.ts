// fwai: the client preferences channel (dobig/fwai_code#631). The server keeps preferences pushed
// to its clients, each key with the time it was pushed; a client adopts each push once, then local
// changes win until the next one. Clients report back what is in effect, kept in memory only.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "../auth.ts";

/** What a push holds: the ClientSettings web and desktop share, web's own storage, and mobile's. */
export const FWAI_CLIENT_PREFERENCE_BLOCKS = [
  "clientSettings",
  "webPreferences",
  "mobilePreferences",
] as const;
export type FwaiClientPreferenceBlock = (typeof FWAI_CLIENT_PREFERENCE_BLOCKS)[number];

/** ClientSettings the theme tools set with their own time; a push cannot. */
export const FWAI_CLIENT_SETTINGS_UNPUSHABLE_KEYS: ReadonlySet<string> = new Set([
  "sidebarRowLayout",
  "sidebarRowLayoutSetAt",
]);

/** Project order in the web UI state; the rest of that storage key is per-window state. */
export const FWAI_WEB_PROJECT_ORDER_KEY = "t3code:ui-state:v1#projectOrder";

/**
 * Web and desktop preferences, by the storage key they live under and with its stored JSON value.
 * Each client checks a value against the schema its owner reads it with before adopting it.
 */
export const FWAI_WEB_PREFERENCE_KEYS = [
  "t3code:typography-advanced",
  "t3code:usage-page-preferences:v1",
  "t3code:pull-request-comment-filter:v1",
  "t3code:themes:v1",
  "t3code:theme-halves:v1",
  FWAI_WEB_PROJECT_ORDER_KEY,
  "t3.issues.savedViews",
  "t3.pullRequests.savedViews",
  "t3code:voice-audio-grant:v1",
  "t3code:voice-cleanup-grant:v1",
  "t3code:voice-raw-audio:v1",
  "t3code.hiddenNavigationEntries",
  "t3code.resizeImageAttachments",
  "t3code.diffHideTestFiles",
] as const;
export type FwaiWebPreferenceKey = (typeof FWAI_WEB_PREFERENCE_KEYS)[number];

/** The mobile app's own preferences a push may set; the rest are its working state. */
export const FWAI_MOBILE_PREFERENCE_KEYS = [
  "themeId",
  "lightThemeId",
  "darkThemeId",
  "themeMode",
  "androidNavigationStyle",
  "baseFontSize",
  "fontId",
  "monoFontId",
  "terminalFontSize",
  "markdownFontSize",
  "codeFontSize",
  "codeWordBreak",
  "navigationTabOrder",
  "hiddenNavigationTabs",
  "composerEnterBehavior",
  "followUpBehavior",
  "projectGroupingEnabled",
  "projectGroupingMode",
  "streamingHapticsEnabled",
  "resizeImageAttachments",
  "threadSwipes",
  "useLastProjectForNewThreads",
  "language",
  "toolCallVisibility",
  "openThreadsAtLastUserMessage",
  "mathRenderingEnabled",
  "usageLimitsShowUsed",
  "workingShelfEnabled",
  "boringSidebarEnabled",
  "notificationsOnlyWhenNeeded",
  "liveActivitiesEnabled",
  "crashReportsEnabled",
  "connectionTracesEnabled",
  "dictationEnabled",
  "rawAudioEnabled",
  "voiceModeEnabled",
  "readAloud",
  "pullRequestMergeMethod",
  "pullRequestHideTestFiles",
  "pullRequestHideViewedFiles",
  "reviewDefaultSection",
  "pullRequestActivityVisibility",
  "pullRequestSavedViews",
  "issueSavedViews",
  "microphones",
  "modelFavorites",
] as const;

const SetAt = Schema.String.check(Schema.isMaxLength(64));
const PreferenceKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));

/** One pushed value and when it was pushed; clients adopt it once per `setAt`. */
export const FwaiClientPreferenceEntry = Schema.Struct({ value: Schema.Json, setAt: SetAt });
export type FwaiClientPreferenceEntry = typeof FwaiClientPreferenceEntry.Type;

const Entries = Schema.Record(Schema.String, FwaiClientPreferenceEntry).pipe(
  Schema.withDecodingDefault(Effect.succeed({})),
);

/** The pushed preferences a server keeps in its settings, every key with its own push time. */
export const FwaiClientPreferencesPush = Schema.Struct({
  clientSettings: Entries,
  webPreferences: Entries,
  mobilePreferences: Entries,
});
export type FwaiClientPreferencesPush = typeof FwaiClientPreferencesPush.Type;

export const EMPTY_FWAI_CLIENT_PREFERENCES_PUSH: FwaiClientPreferencesPush = {
  clientSettings: {},
  webPreferences: {},
  mobilePreferences: {},
};

const Values = Schema.Record(PreferenceKey, Schema.Json);

/** Values to push, by block and key; each key pushed gets a new push time. */
export const FwaiClientPreferencesPushInput = Schema.Struct({
  clientSettings: Schema.optionalKey(Values),
  webPreferences: Schema.optionalKey(Values),
  mobilePreferences: Schema.optionalKey(Values),
});
export type FwaiClientPreferencesPushInput = typeof FwaiClientPreferencesPushInput.Type;

export const FwaiClientKind = Schema.Literals(["web", "desktop", "mobile"]);
export type FwaiClientKind = typeof FwaiClientKind.Type;

/** What one client has in effect now. */
export const FwaiClientPreferencesReport = Schema.Struct({
  /** Stable for the install, so a reconnect replaces its earlier report. */
  clientId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  kind: FwaiClientKind,
  name: Schema.String.check(Schema.isMaxLength(128)),
  clientSettings: Schema.optionalKey(Schema.JsonObject),
  webPreferences: Schema.optionalKey(Schema.JsonObject),
  mobilePreferences: Schema.optionalKey(Schema.JsonObject),
});
export type FwaiClientPreferencesReport = typeof FwaiClientPreferencesReport.Type;

/** A connected client's last report. */
export const FwaiReportedClientPreferences = Schema.Struct({
  ...FwaiClientPreferencesReport.fields,
  reportedAt: SetAt,
});
export type FwaiReportedClientPreferences = typeof FwaiReportedClientPreferences.Type;

export const FwaiClientPreferencesErrorCode = Schema.Literals([
  "not_owner",
  "invalid",
  "too_large",
]);

export class FwaiClientPreferencesError extends Schema.TaggedError<FwaiClientPreferencesError>()(
  "FwaiClientPreferencesError",
  { code: FwaiClientPreferencesErrorCode, message: Schema.String },
) {}

export const FWAI_CLIENT_PREFERENCES_WS_METHODS = {
  clientPreferencesReport: "fwai.clientPreferences.report",
} as const;

const ReportRpc = Rpc.make(FWAI_CLIENT_PREFERENCES_WS_METHODS.clientPreferencesReport, {
  payload: FwaiClientPreferencesReport,
  error: Schema.Union([FwaiClientPreferencesError, EnvironmentAuthorizationError]),
});

export const FWAI_CLIENT_PREFERENCES_RPCS = [ReportRpc] as const;

/**
 * Every owner client reports, whatever else it may do. Collaborators are refused: the method is not
 * on `ThreadAccessPolicy`'s allowlist, and the service refuses them too.
 */
export const FWAI_CLIENT_PREFERENCES_RPC_SCOPES = {
  [FWAI_CLIENT_PREFERENCES_WS_METHODS.clientPreferencesReport]: AuthOrchestrationReadScope,
} as const;
