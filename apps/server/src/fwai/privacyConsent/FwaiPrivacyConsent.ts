// fwai: the privacy and consent switches the owner's clients keep, set the way their settings
// screens set them: through the client preferences push. Live Activities are the phone's own
// switch (it also links each environment on the relay), so only the phone sets them.
import {
  FWAI_MOBILE_PREFERENCE_KEYS,
  type FwaiClientPreferenceBlock,
  FwaiClientPreferencesError,
  type FwaiClientPreferencesPush,
  type FwaiPrivacyConsentField,
  type FwaiPrivacyConsentResult,
  type FwaiPrivacyConsentValues,
  FwaiVoiceTranscriptionChoice,
  type FwaiWebPreferenceKey,
  type ServerSettingsError,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as FwaiClientPreferences from "../clientPreferences/FwaiClientPreferences.ts";

type MobileKey = (typeof FWAI_MOBILE_PREFERENCE_KEYS)[number];
type Stored =
  | { readonly block: "webPreferences"; readonly key: FwaiWebPreferenceKey }
  | { readonly block: "mobilePreferences"; readonly key: MobileKey };

/** Where each switch lives in the push: the storage key its client's settings screen writes. */
const FIELDS: { readonly [Field in FwaiPrivacyConsentField]-?: Stored } = {
  voiceTranscription: { block: "webPreferences", key: "t3code:voice-audio-grant:v1" },
  voiceTranscriptCleanup: { block: "webPreferences", key: "t3code:voice-cleanup-grant:v1" },
  voiceRawAudio: { block: "webPreferences", key: "t3code:voice-raw-audio:v1" },
  mobileDictation: { block: "mobilePreferences", key: "dictationEnabled" },
  mobileRawAudio: { block: "mobilePreferences", key: "rawAudioEnabled" },
  mobileCrashReports: { block: "mobilePreferences", key: "crashReportsEnabled" },
  mobileConnectionTraces: { block: "mobilePreferences", key: "connectionTracesEnabled" },
  mobileLiveActivities: { block: "mobilePreferences", key: "liveActivitiesEnabled" },
};
const FIELD_NAMES = Object.keys(FIELDS) as ReadonlyArray<FwaiPrivacyConsentField>;

const decodeVoiceChoice = Schema.decodeUnknownOption(FwaiVoiceTranscriptionChoice);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The value a client stores. Each voice grant gets a new id, as choosing it on the settings screen
 * does: a recording is bound to the grant it started under, so a replaced grant stops it.
 */
const toStored = Effect.fn("FwaiPrivacyConsent.toStored")(function* (
  field: FwaiPrivacyConsentField,
  value: NonNullable<FwaiPrivacyConsentValues[FwaiPrivacyConsentField]>,
) {
  switch (field) {
    case "voiceTranscription":
      return value === "off" ? "off" : { id: yield* randomUuidV4, destination: value };
    case "voiceTranscriptCleanup":
      return value === true ? yield* randomUuidV4 : null;
    default:
      return value as boolean;
  }
});

/** A stored value as the tool shows it; none when unset or not readable. */
function fromStored(field: FwaiPrivacyConsentField, stored: unknown): Option.Option<unknown> {
  switch (field) {
    case "voiceTranscription":
      if (stored === "off") return Option.some("off");
      return isRecord(stored) ? decodeVoiceChoice(stored.destination) : Option.none();
    case "voiceTranscriptCleanup":
      if (stored === null) return Option.some(false);
      return typeof stored === "string" ? Option.some(true) : Option.none();
    default:
      return typeof stored === "boolean" ? Option.some(stored) : Option.none();
  }
}

function valuesFrom(
  read: (block: FwaiClientPreferenceBlock, key: string) => unknown,
): Record<string, Schema.Json> {
  const values: Record<string, Schema.Json> = {};
  for (const field of FIELD_NAMES) {
    const { block, key } = FIELDS[field];
    const value = fromStored(field, read(block, key));
    if (Option.isSome(value)) values[field] = value.value as Schema.Json;
  }
  return values;
}

const pushedValues = (push: FwaiClientPreferencesPush) =>
  valuesFrom((block, key) => push[block][key]?.value);

/** The client preference values the switches given are stored as, by block. */
export const privacyPreferenceInput = Effect.fn("FwaiPrivacyConsent.preferenceInput")(function* (
  values: FwaiPrivacyConsentValues,
) {
  const input: Partial<Record<FwaiClientPreferenceBlock, Record<string, Schema.Json>>> = {};
  for (const field of FIELD_NAMES) {
    const value = values[field];
    if (value === undefined) continue;
    const { block, key } = FIELDS[field];
    (input[block] ??= {})[key] = (yield* toStored(field, value)) as Schema.Json;
  }
  if (Object.keys(input).length === 0) {
    return yield* new FwaiClientPreferencesError({
      code: "invalid",
      message: "Give at least one switch in `values`.",
    });
  }
  return input;
});

/** The switches a client's report says it has in effect, by the names `values` takes. */
export const privacyValuesOf = (report: Partial<Record<FwaiClientPreferenceBlock, unknown>>) =>
  valuesFrom((block, key) => (report[block] as Record<string, unknown> | undefined)?.[key]);

/** A client's rejected `block/key` preference names, as the switch names `values` takes. */
export const privacyRejected = (rejected: ReadonlyArray<string>) =>
  FIELD_NAMES.filter((field) => rejected.includes(`${FIELDS[field].block}/${FIELDS[field].key}`));

export class FwaiPrivacyConsent extends Context.Service<
  FwaiPrivacyConsent,
  {
    /** What the server pushes, and what each connected owner client reports it has. */
    readonly read: (
      /** Marks this session's clients as `current`. */
      currentSessionId?: string,
    ) => Effect.Effect<FwaiPrivacyConsentResult, ServerSettingsError>;
    /** Pushes the switches given to every owner client of the environment. */
    readonly set: (
      values: FwaiPrivacyConsentValues,
    ) => Effect.Effect<FwaiPrivacyConsentResult, FwaiClientPreferencesError | ServerSettingsError>;
  }
>()("t3/fwai/privacyConsent/FwaiPrivacyConsent") {}

const make = Effect.gen(function* () {
  const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;

  const read: FwaiPrivacyConsent["Service"]["read"] = Effect.fn("FwaiPrivacyConsent.read")(
    function* (currentSessionId) {
      const pushed = yield* preferences.pushed;
      const reported = yield* preferences.reported;
      const current =
        currentSessionId === undefined
          ? new Set<string>()
          : yield* preferences.clientIdsOf(currentSessionId);
      return {
        pushed: pushedValues(pushed),
        clients: reported.map((report) => ({
          name: report.name,
          kind: report.kind,
          reportedAt: report.reportedAt,
          ...(current.has(report.clientId) ? { current: true } : {}),
          values: valuesFrom((block, key) => report[block]?.[key]),
        })),
      };
    },
  );

  const set: FwaiPrivacyConsent["Service"]["set"] = Effect.fn("FwaiPrivacyConsent.set")(
    function* (values) {
      const pushed = yield* preferences.push(yield* privacyPreferenceInput(values));
      return { pushed: pushedValues(pushed) };
    },
  );

  return FwaiPrivacyConsent.of({ read, set });
});

export const layer = Layer.effect(FwaiPrivacyConsent, make);
