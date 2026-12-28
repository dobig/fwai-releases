import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { RuntimeMode } from "../providerPolicy.ts";

/**
 * Set by the server only: who a run started later on a caller's behalf acts as, so it never runs
 * as the owner when a group chat or another account asked for it. The account, its runtime mode
 * ceiling and the group chat request it comes of.
 */
export const FwaiRunIdentityFields = {
  actingAccountId: Schema.optional(TrimmedNonEmptyString),
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  originBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
  /** A scheduled task's or webhook's run, or one that comes of it: nobody answers a card. */
  unattended: Schema.optional(Schema.Boolean),
  /**
   * The owner session whose message started the caller's turn, when it is the owner's own: a pull
   * request watch's wakes and an async answer's run borrow that client.
   */
  originClientSessionId: Schema.optional(TrimmedNonEmptyString),
} as const;

/** Set by the server only: the group chat request whose work forked the thread. */
export const FwaiThreadForkCommandFields = {
  originBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
} as const;
