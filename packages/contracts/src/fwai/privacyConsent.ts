// fwai: `fwai_privacy_consent`: the privacy and consent switches the owner's clients keep, set
// through the client preferences push.
import * as Schema from "effect/Schema";

import { VoiceTranscriptionDestination } from "../settings.ts";
import { FwaiClientKind } from "./clientPreferences.ts";

/** Where web and desktop send microphone audio, or "off". */
export const FwaiVoiceTranscriptionChoice = Schema.Union([
  Schema.Literal("off"),
  Schema.Struct({ kind: Schema.Literal("device") }),
  VoiceTranscriptionDestination,
]);
export type FwaiVoiceTranscriptionChoice = typeof FwaiVoiceTranscriptionChoice.Type;

const Switch = (description: string) =>
  Schema.optionalKey(Schema.Boolean.annotate({ description }));

/** Each switch by name; an absent one is left as it is (in a read: the client's default). */
export const FwaiPrivacyConsentValues = Schema.Struct({
  voiceTranscription: Schema.optionalKey(
    FwaiVoiceTranscriptionChoice.annotate({
      description:
        'Web and desktop: where dictated audio goes: "off", an environment that transcribes it, a cloud provider through an environment, or "device" (Apple Speech, macOS desktop app). A cloud provider needs its speech key saved first (`fwai_credentials`). Unset: asked on first use.',
    }),
  ),
  voiceTranscriptCleanup: Switch(
    "Web and desktop: let a model clean up dictated text before it is inserted. Unset: off.",
  ),
  voiceRawAudio: Switch(
    "Web and desktop: attach the recording instead of its transcript when the model takes audio. Unset: off.",
  ),
  mobileDictation: Switch("Mobile: dictation in the composer. Unset: on."),
  mobileRawAudio: Switch(
    "Mobile: attach the recording instead of its transcript when the model takes audio. Unset: off.",
  ),
  mobileCrashReports: Switch("Mobile: send crash reports. Unset: on."),
  mobileConnectionTraces: Switch("Mobile: send fwai Connect connection traces. Unset: on."),
  mobileLiveActivities: Switch(
    "Mobile: Live Activities and Android ongoing activity for this environment's agents. Unset: on.",
  ),
});
export type FwaiPrivacyConsentValues = typeof FwaiPrivacyConsentValues.Type;
export type FwaiPrivacyConsentField = keyof FwaiPrivacyConsentValues;

export const FwaiPrivacyConsentInput = Schema.Struct({
  action: Schema.Literals(["read", "set"]),
  target: Schema.optionalKey(
    Schema.Literals(["current", "all"]).annotate({
      description:
        "`current` (default): only the client the user sent this message from, now; Live Activities need it to be the phone. `all`: every client of the user, each when it next connects; not for Live Activities.",
    }),
  ),
  values: Schema.optionalKey(
    FwaiPrivacyConsentValues.annotate({ description: "For set: the switches to change." }),
  ),
});
export type FwaiPrivacyConsentInput = typeof FwaiPrivacyConsentInput.Type;

/** Switches by the names `values` takes; kept loose so the result does not repeat their schemas. */
const ReadValues = Schema.Record(Schema.String, Schema.Json);

export const FwaiPrivacyConsentResult = Schema.Struct({
  /** `all`: what the server pushes to every owner client now. */
  pushed: Schema.optionalKey(ReadValues),
  /** `current`: what the client this message came from has in effect now. */
  current: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, kind: FwaiClientKind, values: ReadValues }),
  ),
  /** `current`: switches that client did not take (another kind of client's, or invalid). */
  rejected: Schema.optionalKey(Schema.Array(Schema.String)),
  /** For read: each connected owner client's own report of what it has in effect. */
  clients: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        kind: FwaiClientKind,
        reportedAt: Schema.String,
        /** The client this message came from. */
        current: Schema.optionalKey(Schema.Boolean),
        values: ReadValues,
      }),
    ),
  ),
});
export type FwaiPrivacyConsentResult = typeof FwaiPrivacyConsentResult.Type;
