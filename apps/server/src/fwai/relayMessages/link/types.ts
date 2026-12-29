import * as Effect from "effect/Effect";

import type { DesktopFeatureMessages } from "../undelivered.ts";

// fwai: linked threads on the message channel (`link.*`). Nothing is registered yet, so links
// keep their envelopes and outbox.

export const linkDesktopMessages: Effect.Effect<DesktopFeatureMessages> = Effect.succeed({
  types: [],
  undelivered: [],
});
