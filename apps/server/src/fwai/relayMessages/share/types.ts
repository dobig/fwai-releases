import * as Effect from "effect/Effect";

import type { DesktopFeatureMessages } from "../undelivered.ts";

// fwai: thread shares on the message channel (`share.*`). Nothing is registered yet, so the old
// grant push and its polling stay the only path.

export const shareDesktopMessages: Effect.Effect<DesktopFeatureMessages> = Effect.succeed({
  types: [],
  undelivered: [],
});
