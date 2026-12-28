import * as Effect from "effect/Effect";

/** The page is on screen; its share push channel then retries within seconds. */
export const fwaiDocumentVisible = Effect.sync(() => document.visibilityState === "visible");
