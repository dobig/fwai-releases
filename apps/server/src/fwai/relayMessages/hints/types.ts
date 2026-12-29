import * as Effect from "effect/Effect";

import type { DesktopFeatureMessages } from "../undelivered.ts";

// fwai: the relay's hints on the message channel (`vault.changed`). Nothing is registered yet,
// so the vault hint keeps arriving through the tunnel.

export const hintDesktopMessages: Effect.Effect<DesktopFeatureMessages> = Effect.succeed({
  types: [],
  undelivered: [],
});
