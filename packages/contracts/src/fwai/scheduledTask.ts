import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

/** Spread into upstream's `ScheduledTask`. */
export const FwaiScheduledTaskFields = {
  /** The account its runs act for, taken from the run that created it; absent for the owner. */
  actingAccountId: Schema.optional(TrimmedNonEmptyString),
} as const;
