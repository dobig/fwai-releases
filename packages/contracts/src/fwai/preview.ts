import { Schema } from "effect";

/** Spread into upstream's `PreviewSessionSnapshot`. */
export const FwaiPreviewSessionSnapshotFields = {
  /** A server tab the desktop could not paint; headless Chromium renders it until it closes. */
  serverHost: Schema.optional(Schema.Literal("headless")),
} as const;
