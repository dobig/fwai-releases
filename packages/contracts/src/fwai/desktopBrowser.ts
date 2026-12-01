import * as Schema from "effect/Schema";

/** Spread into upstream's `DesktopBrowserEvent`. */
export const FwaiDesktopBrowserEvents = [
  /** Whether the desktop can paint its guests now; a locked or hidden app produces no frames. */
  Schema.Struct({ type: Schema.Literal("paintable"), paintable: Schema.Boolean }),
] as const;
