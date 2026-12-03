import * as Schema from "effect/Schema";

import { NonNegativeInt } from "../baseSchemas.ts";

/**
 * fwai Connect managed tunnels on the caller's account, counted as the relay counts them when it
 * admits a new tunnel (tunnels being set up included), and the cap a new one is checked against.
 */
export const RelayManagedTunnelUsage = Schema.Struct({
  activeTunnels: NonNegativeInt,
  maxTunnels: NonNegativeInt,
});
export type RelayManagedTunnelUsage = typeof RelayManagedTunnelUsage.Type;
