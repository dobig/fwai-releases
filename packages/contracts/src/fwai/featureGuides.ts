import * as Schema from "effect/Schema";

// fwai: which feature guides an account has seen, and on which kind of device. A guide's id is the
// client's (client-runtime `fwai/guides`); the relay only remembers it.

/** `computer` is the web and desktop app, `phone` the native one. */
export const FeatureGuideEnd = Schema.Literals(["computer", "phone"]);
export type FeatureGuideEnd = typeof FeatureGuideEnd.Type;

export const FeatureGuideId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u));

/** How many marks an account keeps; one more is dropped, and only its own device remembers it. */
export const FEATURE_GUIDE_MARKS_LIMIT = 200;

export const FeatureGuideSeen = Schema.Struct({ guideId: FeatureGuideId, end: FeatureGuideEnd });
export type FeatureGuideSeen = typeof FeatureGuideSeen.Type;

export const RelayFeatureGuidesResponse = Schema.Struct({ seen: Schema.Array(FeatureGuideSeen) });
export type RelayFeatureGuidesResponse = typeof RelayFeatureGuidesResponse.Type;
