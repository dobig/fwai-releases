import type { PreviewError, PreviewSessionSnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

/** Moves a server tab off the desktop; clients stop rendering it natively. */
export type HostHeadless = (input: {
  readonly threadId: string;
  readonly tabId: string;
}) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;

interface Session {
  readonly threadId: string;
  readonly tabId: string;
  readonly snapshot: PreviewSessionSnapshot;
}

/**
 * `PreviewManager.hostHeadless`'s session mutation: the tab leaves the desktop for headless
 * Chromium, and clients stop rendering it natively.
 */
export const hostSessionHeadless = Effect.fn("PreviewManager.hostSessionHeadless")(function* (
  session: Session,
) {
  if (session.snapshot.serverHost === "headless") {
    return { next: session, emit: null, result: session.snapshot };
  }
  const snapshot: PreviewSessionSnapshot = {
    ...session.snapshot,
    serverHost: "headless",
    updatedAt: DateTime.formatIso(yield* DateTime.now),
  };
  return {
    next: { ...session, snapshot },
    emit: {
      type: "navigated" as const,
      threadId: session.threadId,
      tabId: session.tabId,
      createdAt: snapshot.updatedAt,
      snapshot,
    },
    result: snapshot,
  };
});
